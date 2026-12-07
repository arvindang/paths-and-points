import { DurableObject } from "cloudflare:workers";
import { newLockToken } from "./ids.ts";
import type { Env } from "./index.ts";
import { type Issue, type VectorDoc, emptyDoc, validate } from "./schema.ts";
import { type EditOp, allIds, applyOps, canonical, diff, findArtboard, findLayer } from "./tree.ts";

/** How long a start_edit claim holds before another session may take the doc. */
const LOCK_MS = 10 * 60 * 1000;
export const MAX_DOC_BYTES = 512 * 1024;

export class ToolError extends Error {}

export interface DocState {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  version: number;
  status: "ready" | "working";
  task: string | null;
  scope: string[];
  lockExpiresAt: number | null;
  doc: VectorDoc;
}

export interface VersionInfo { version: number; summary: string; by: string; at: number; changed: string[] }

export interface Alias {
  oldId: string;
  /** Null when the id was removed without a successor. */
  newId: string | null;
  version: number;
  was: unknown;
}

export interface CommitResult {
  version: number;
  doc: VectorDoc;
  added: string[];
  changed: string[];
  removed: string[];
  renames: Record<string, string>;
  warnings: string[];
  unchanged: boolean;
}

export type ServerMessage =
  | { type: "doc"; version: number; summary: string; changed: string[]; by: string; renames: Record<string, string> }
  | { type: "claim"; status: "ready" | "working"; task: string | null; scope: string[]; lockExpiresAt: number | null }
  | { type: "name"; name: string };

interface VersionRow {
  version: number;
  doc: string;
  summary: string;
  changed: string;
  by: string;
  created_at: number;
  [key: string]: SqlStorageValue;
}

interface AliasRow {
  old_id: string;
  new_id: string | null;
  version: number;
  was: string | null;
  created_at: number;
  [key: string]: SqlStorageValue;
}

/** "Invalid doc: 2 problems. artboards[0].layers[3].of: …" — one line per issue. */
export function issuesMessage(prefix: "Invalid doc" | "Invalid edit", issues: Issue[]): string {
  const shown = issues.slice(0, 20).map((i) => (i.path && !i.path.startsWith("ops[") ? `${i.path}: ${i.message}` : i.message));
  const more = issues.length > shown.length ? ` …and ${issues.length - shown.length} more.` : "";
  return `${prefix}: ${issues.length} problem${issues.length === 1 ? "" : "s"}. ${shown.join(" · ")}${more} Nothing was saved.`;
}

/** Validation the Durable Object can run on its own: pure TS, no fonts or geometry. */
export function checkDoc(doc: VectorDoc): string {
  const json = canonical(doc);
  if (json.length > MAX_DOC_BYTES) throw new ToolError(`Doc too large: ${Math.round(json.length / 1024)} KB (limit ${MAX_DOC_BYTES / 1024} KB).`);
  const issues = validate(doc);
  if (issues.length) throw new ToolError(issuesMessage("Invalid doc", issues));
  return json;
}

/**
 * One Durable Object per doc. It owns the doc and its history, serializes every write (so claims
 * can't race), and fans changes out to open viewers over hibernatable WebSockets. It never renders.
 */
export class VectorDocFile extends DurableObject<Env> {
  private sql: SqlStorage;
  /** False until init() runs. Lookups of a doc that doesn't exist must not write, or they'd count as stored objects. */
  private ready: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ready = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray()[0].n > 0;
  }

  private createSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS versions (
        version INTEGER PRIMARY KEY, doc TEXT NOT NULL, summary TEXT NOT NULL, changed TEXT NOT NULL, by TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS aliases (
        old_id TEXT PRIMARY KEY, new_id TEXT, version INTEGER NOT NULL, was TEXT, created_at INTEGER NOT NULL
      );
    `);
    this.ready = true;
  }

  // ---------- meta ----------

  private meta(key: string): string | null {
    if (!this.ready) return null;
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? row.value : null;
  }
  private setMeta(key: string, value: string | null) {
    if (value === null) this.sql.exec("DELETE FROM meta WHERE key = ?", key);
    else this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  private requireDoc() {
    if (!this.meta("id")) throw new ToolError("Doc not found. Check the link, or create one with create_doc.");
  }
  private version(): number {
    return Number(this.meta("version") ?? 0);
  }

  /** Create the doc. A doc body, if given, becomes version 1 (it must already pass checkDoc). */
  async init(id: string, name: string, doc?: VectorDoc, by = "agent"): Promise<DocState> {
    if (doc) checkDoc(doc);
    if (!this.ready) this.createSchema();
    if (!this.meta("id")) {
      const now = Date.now();
      this.setMeta("id", id);
      this.setMeta("name", name);
      this.setMeta("created_at", String(now));
      this.setMeta("updated_at", String(now));
      this.setMeta("version", "0");
      this.sql.exec("INSERT INTO versions (version, doc, summary, changed, by, created_at) VALUES (0, ?, 'Empty doc', '[]', ?, ?)", canonical(emptyDoc()), by, now);
      if (doc) this.commit(doc, { summary: "Created", by });
    }
    return this.getState();
  }

  async exists(): Promise<boolean> {
    return !!this.meta("id");
  }

  private claim() {
    const lock = this.meta("lock");
    const expires = Number(this.meta("lock_expires") ?? 0);
    const live = !!lock && expires > Date.now();
    return {
      live,
      lock: live ? lock : null,
      task: live ? this.meta("task") : null,
      scope: live ? (JSON.parse(this.meta("scope") ?? "[]") as string[]) : [],
      expires: live ? expires : null,
    };
  }
  private clearClaim() {
    for (const k of ["lock", "lock_expires", "task", "scope"]) this.setMeta(k, null);
  }
  private claimMessage(): ServerMessage {
    const c = this.claim();
    return { type: "claim", status: c.live ? "working" : "ready", task: c.task, scope: c.scope, lockExpiresAt: c.expires };
  }

  async getState(): Promise<DocState> {
    this.requireDoc();
    const c = this.claim();
    return {
      id: this.meta("id")!,
      name: this.meta("name")!,
      createdAt: Number(this.meta("created_at")),
      updatedAt: Number(this.meta("updated_at")),
      version: this.version(),
      status: c.live ? "working" : "ready",
      task: c.task,
      scope: c.scope,
      lockExpiresAt: c.expires,
      doc: this.docAt(this.version())!.doc,
    };
  }

  async rename(name: string): Promise<void> {
    this.requireDoc();
    this.setMeta("name", name);
    this.broadcast({ type: "name", name });
  }

  // ---------- versions ----------

  private docAt(version: number): { doc: VectorDoc; row: VersionRow } | null {
    const row = this.sql.exec<VersionRow>("SELECT * FROM versions WHERE version = ?", version).toArray()[0];
    return row ? { doc: JSON.parse(row.doc) as VectorDoc, row } : null;
  }

  async getDoc(version?: number): Promise<{ version: number; doc: VectorDoc; summary: string; by: string; at: number }> {
    this.requireDoc();
    const v = version ?? this.version();
    const t = this.docAt(v);
    if (!t) throw new ToolError(`Version ${v} not found: this doc is at v${this.version()}.`);
    return { version: v, doc: t.doc, summary: t.row.summary, by: t.row.by, at: t.row.created_at };
  }

  async listVersions(limit = 10): Promise<VersionInfo[]> {
    this.requireDoc();
    return this.sql
      .exec<VersionRow>("SELECT version, summary, changed, by, created_at FROM versions ORDER BY version DESC LIMIT ?", Math.max(1, Math.min(200, limit)))
      .toArray()
      .map((r) => ({ version: r.version, summary: r.summary, by: r.by, at: r.created_at, changed: JSON.parse(r.changed) }));
  }

  /** Ids that differ between `version` and now, or null if that version isn't kept. */
  async changedSince(version: number): Promise<string[] | null> {
    this.requireDoc();
    return this.changedSinceSync(version);
  }
  private changedSinceSync(version: number): string[] | null {
    const now = this.version();
    if (version >= now) return [];
    const then = this.docAt(version);
    if (!then) return null;
    const d = diff(then.doc, this.docAt(now)!.doc);
    return [...d.added, ...d.changed, ...d.removed];
  }

  async lookupAliases(ids: string[]): Promise<Record<string, Alias>> {
    this.requireDoc();
    const out: Record<string, Alias> = {};
    for (const id of new Set(ids)) {
      const r = this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE old_id = ?", id).toArray()[0];
      if (r) out[id] = { oldId: r.old_id, newId: r.new_id, version: r.version, was: r.was ? JSON.parse(r.was) : null };
    }
    return out;
  }

  // ---------- claims ----------

  private assertClaimable(lock?: string) {
    const c = this.claim();
    if (!c.live || c.lock === lock) return;
    const mins = Math.ceil((c.expires! - Date.now()) / 60000);
    const task = c.task ? ` (task: ${c.task})` : "";
    if (!lock) {
      throw new ToolError(
        `The doc is claimed${task} and this call didn't pass its lock. If you claimed it with start_edit, call again with the lock it returned. ` +
          `Otherwise it's being edited by another session: its claim expires in ~${mins} min, so try again later.`,
      );
    }
    throw new ToolError(`The doc is being edited by another session${task}; the lock you passed isn't the current claim. Its claim expires in ~${mins} min.`);
  }

  private assertBase(baseVersion?: number) {
    const now = this.version();
    if (baseVersion === undefined || baseVersion === now) return;
    const changed = this.changedSinceSync(baseVersion);
    const what = changed === null ? "" : changed.length ? ` Changed since: ${changed.join(", ")}.` : "";
    throw new ToolError(`Version conflict: the doc is at v${now}, you edited v${baseVersion}.${what} Call resolve (or get_doc) again and reapply your change.`);
  }

  async startEdit(input: { task: string; scope?: string[]; lock?: string }): Promise<{ lock: string; baseVersion: number; lockExpiresAt: number }> {
    this.requireDoc();
    this.assertClaimable(input.lock);
    const c = this.claim();
    const lock = input.lock && c.lock === input.lock ? input.lock : newLockToken();
    const expires = Date.now() + LOCK_MS;
    this.setMeta("lock", lock);
    this.setMeta("lock_expires", String(expires));
    this.setMeta("task", input.task);
    this.setMeta("scope", JSON.stringify(input.scope ?? []));
    this.broadcast(this.claimMessage());
    return { lock, baseVersion: this.version(), lockExpiresAt: expires };
  }

  async releaseEdit(lock?: string): Promise<void> {
    this.requireDoc();
    this.assertClaimable(lock);
    this.clearClaim();
    this.broadcast(this.claimMessage());
  }

  // ---------- writes ----------

  async writeDoc(input: { doc: VectorDoc; lock?: string; baseVersion?: number; summary?: string; renames?: Record<string, string>; keepClaim?: boolean; by: string }): Promise<CommitResult> {
    this.requireDoc();
    this.assertClaimable(input.lock);
    this.assertBase(input.baseVersion);
    checkDoc(input.doc);
    const prev = this.docAt(this.version())!.doc;
    const renames = input.renames ?? {};
    const prevIds = new Set(allIds(prev)), nextIds = new Set(allIds(input.doc));
    const bad = Object.entries(renames).flatMap(([from, to]) => [
      ...(prevIds.has(from) ? [] : [`renames: "${from}" isn't in the current doc`]),
      ...(nextIds.has(to) ? [] : [`renames: "${to}" isn't in the new doc`]),
      ...(nextIds.has(from) ? [`renames: "${from}" is still in the new doc`] : []),
    ]);
    if (bad.length) throw new ToolError(`Invalid doc: ${bad.join(" · ")}. Nothing was saved.`);
    const result = this.commit(input.doc, { summary: input.summary || "Rewrote the doc", by: input.by, renames, keepClaim: input.keepClaim });
    if (result.removed.length) {
      const s = result.removed;
      result.warnings.unshift(
        `This write removed ${s.join(", ")}. Links to ${s.length === 1 ? "it" : "them"} now resolve as removed. If you renamed ${s.length === 1 ? "it" : "them"}, write again with renames or use edit_layers rename.`,
      );
    }
    return result;
  }

  async applyEdit(input: { ops: EditOp[]; lock?: string; baseVersion?: number; summary?: string; keepClaim?: boolean; by: string }): Promise<CommitResult> {
    this.requireDoc();
    this.assertClaimable(input.lock);
    this.assertBase(input.baseVersion);
    const prev = this.docAt(this.version())!.doc;
    const r = applyOps(prev, input.ops);
    if (!r.ok) throw new ToolError(issuesMessage("Invalid edit", r.issues));
    const json = canonical(r.doc);
    if (json.length > MAX_DOC_BYTES) throw new ToolError(`Doc too large: ${Math.round(json.length / 1024)} KB (limit ${MAX_DOC_BYTES / 1024} KB).`);
    const auto = input.ops
      .slice(0, 4)
      .map((o) => `${o.op} ${"id" in o ? o.id : o.op === "add" ? o.layer?.id : o.op === "add_artboard" ? o.artboard?.id : ""}${o.op === "rename" ? ` → ${o.to}` : ""}`)
      .join(", ");
    return this.commit(r.doc, { summary: input.summary || `edit_layers: ${auto}${input.ops.length > 4 ? ", …" : ""}`, by: input.by, renames: r.renames, keepClaim: input.keepClaim });
  }

  /** Store a new version (the doc is already valid), record aliases, end the claim, broadcast. Every version is kept. */
  private commit(next: VectorDoc, opts: { summary: string; by: string; renames?: Record<string, string>; keepClaim?: boolean }): CommitResult {
    const now = Date.now();
    const cur = this.version();
    const prev = this.docAt(cur)!.doc;
    const doc = JSON.parse(canonical({ units: "px", ...next })) as VectorDoc;
    const renames = opts.renames ?? {};
    const d = diff(prev, doc);
    const renamedFrom = new Set(Object.keys(renames));
    const removed = d.removed.filter((id) => !renamedFrom.has(id));
    const warnings: string[] = [];
    const finish = () => {
      if (!opts.keepClaim) this.clearClaim();
      else if (this.claim().live) this.setMeta("lock_expires", String(now + LOCK_MS));
      this.broadcast(this.claimMessage());
    };
    if (!d.added.length && !d.changed.length && !d.removed.length) {
      finish();
      return { version: cur, doc: prev, added: [], changed: [], removed: [], renames: {}, unchanged: true, warnings: [`Nothing changed: the doc is the same as v${cur}.`] };
    }
    const version = cur + 1;
    const renamedTo = new Set(Object.values(renames));
    for (const id of d.added) {
      const a = this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE old_id = ?", id).toArray()[0];
      if (!a) continue;
      this.sql.exec("DELETE FROM aliases WHERE old_id = ?", id);
      if (!renamedTo.has(id)) {
        warnings.push(`"${id}" was ${a.new_id ? `renamed to "${a.new_id}"` : "removed"} in v${a.version}; old links to "${id}" now point at this new layer. Prefer a new id unless it's the same thing.`);
      }
    }
    for (const [from, to] of Object.entries(renames)) {
      this.sql.exec("UPDATE aliases SET new_id = ?, version = ? WHERE new_id = ?", to, version, from);
      this.sql.exec(
        "INSERT INTO aliases (old_id, new_id, version, was, created_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(old_id) DO UPDATE SET new_id = excluded.new_id, version = excluded.version, was = NULL",
        from, to, version, now,
      );
    }
    this.sql.exec("DELETE FROM aliases WHERE old_id = new_id");
    for (const id of removed) {
      if (id === "swatches" || id === "fonts") continue;
      const was = canonical(findLayer(prev, id)?.layer ?? (() => { const a = findArtboard(prev, id); return a ? { ...a, layers: undefined } : null; })());
      this.sql.exec("UPDATE aliases SET new_id = NULL, version = ?, was = ? WHERE new_id = ?", version, was, id);
      this.sql.exec(
        "INSERT INTO aliases (old_id, new_id, version, was, created_at) VALUES (?, NULL, ?, ?, ?) ON CONFLICT(old_id) DO UPDATE SET new_id = NULL, version = excluded.version, was = excluded.was",
        id, version, was, now,
      );
    }
    const changed = [...d.added, ...d.changed, ...d.removed];
    this.sql.exec(
      "INSERT INTO versions (version, doc, summary, changed, by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      version, canonical(doc), opts.summary.slice(0, 200), JSON.stringify(changed), opts.by, now,
    );
    this.setMeta("version", String(version));
    this.setMeta("updated_at", String(now));
    this.broadcast({ type: "doc", version, summary: opts.summary, changed, by: opts.by, renames });
    finish();
    return { version, doc, added: d.added, changed: d.changed, removed, renames, warnings, unchanged: false };
  }

  // ---------- live viewer ----------

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (message === "ping") ws.send("pong");
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, "bye");
    } catch {}
  }

  private broadcast(msg: ServerMessage) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {}
    }
  }
}
