import { DurableObject } from "cloudflare:workers";
import { newCommentId, newLockToken, newThreadId } from "./ids.ts";
import type { Env } from "./index.ts";
import { type Issue, type VectorDoc, emptyDoc, formatRef, parseRef, refTop, validate } from "./schema.ts";
import { type EditOp, allIds, applyOps, canonical, diff, findArtboard, findLayer, refProblem } from "./tree.ts";
import {
  type ArtboardNotes, type AuthorKind, type CollabMessage, type OrphanedComment, type RefTarget, type Thread, type ThreadStatus, type VersionDiff,
  LIMITS_COLLAB,
} from "./collab.ts";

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
  /** Open threads this write detached (their ref was removed or no longer fits). */
  orphaned: OrphanedComment[];
  /** Open threads on the doc after the write. */
  openComments: number;
}

export type ServerMessage =
  | { type: "doc"; version: number; summary: string; changed: string[]; by: string; renames: Record<string, string> }
  | { type: "claim"; status: "ready" | "working"; task: string | null; scope: string[]; lockExpiresAt: number | null }
  | { type: "name"; name: string }
  | CollabMessage;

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

interface ThreadRow {
  id: string;
  ref: string;
  rel: string | null;
  version: number;
  status: ThreadStatus;
  resolved_by: string | null;
  resolved_at: number | null;
  created_at: number;
  updated_at: number;
  [key: string]: SqlStorageValue;
}

interface CommentRow {
  id: string;
  thread_id: string;
  author_id: string;
  author_name: string;
  author_kind: AuthorKind;
  author_key: string | null;
  body: string;
  created_at: number;
  [key: string]: SqlStorageValue;
}

interface NotesRow {
  artboard: string;
  body: string;
  version: number;
  updated_at: number;
  updated_by: string;
  updated_by_kind: AuthorKind;
  [key: string]: SqlStorageValue;
}

/** Who wrote a comment. There's no auth: people are a random id + name kept in their browser, and `secret` lets only that browser delete what it wrote. */
export interface CommentAuthor {
  id: string;
  name: string;
  kind: AuthorKind;
  secret?: string;
}

const cleanBody = (body: string) => {
  const b = (body ?? "").replace(/\r\n?/g, "\n").trim();
  if (!b) throw new ToolError("A comment needs some text.");
  if (b.length > LIMITS_COLLAB.commentChars) throw new ToolError(`Comment too large: ${b.length} characters (limit ${LIMITS_COLLAB.commentChars}).`);
  return b;
};
const cleanName = (name: string | undefined) => (name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
const cleanAuthor = (a: CommentAuthor): CommentAuthor => {
  const name = cleanName(a?.name);
  if (!name || !/^[a-z0-9:_-]{2,48}$/i.test(a?.id ?? "")) throw new ToolError("A comment needs an author id and name.");
  if (a.kind !== "agent" && !/^[a-z0-9]{24,64}$/i.test(a.secret ?? "")) throw new ToolError("A comment needs the author's key.");
  return { id: a.id, name, kind: a.kind === "agent" ? "agent" : "person", secret: a.secret };
};
const cleanRel = (v: unknown): [number, number] | null =>
  Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "number" && Number.isFinite(x))
    ? [Math.min(1, Math.max(0, v[0])), Math.min(1, Math.max(0, v[1]))].map((x) => Math.round(x * 10000) / 10000) as [number, number]
    : null;
const excerpt = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

async function keyHash(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pp-author:${secret}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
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
  /** Comment tables arrived after docs existed, so they're created on the first comment, not in createSchema. */
  private commentsReady: boolean;
  /** And notes, with the first write. */
  private notesReady: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    const tables = new Set(this.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((r) => r.name));
    this.ready = tables.has("meta");
    this.commentsReady = tables.has("threads");
    this.notesReady = tables.has("notes");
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

  /** Ids added, changed or removed between two kept versions (to defaults to now). */
  async diffVersions(from: number, to?: number): Promise<VersionDiff> {
    this.requireDoc();
    const t = to ?? this.version();
    const a = this.docAt(from), b = this.docAt(t);
    if (!a || !b) throw new ToolError(`Version ${!a ? from : t} not found: this doc is at v${this.version()}.`);
    const d = diff(a.doc, b.doc);
    return { from, to: t, added: d.added, changed: d.changed, removed: d.removed };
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
      return { version: cur, doc: prev, added: [], changed: [], removed: [], renames: {}, unchanged: true, warnings: [`Nothing changed: the doc is the same as v${cur}.`], orphaned: [], openComments: this.openCount() };
    }
    const before = this.commentsReady ? this.targets(prev) : null;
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
    // notes follow their artboard through a rename
    if (this.notesReady) for (const [from, to] of Object.entries(renames)) {
      if (findArtboard(prev, from)) this.sql.exec("UPDATE notes SET artboard = ? WHERE artboard = ? AND NOT EXISTS (SELECT 1 FROM notes WHERE artboard = ?)", to, from, to);
    }
    const orphaned: OrphanedComment[] = [];
    if (before) {
      const after = this.targets(doc);
      const open = new Set(this.sql.exec<{ id: string }>("SELECT id FROM threads WHERE status = 'open'").toArray().map((r) => r.id));
      for (const [id, t] of after) {
        const b = before.get(id);
        if (!b || !open.has(id) || !(b.status === "ok" || b.status === "renamed") || !(t.status === "removed" || t.status === "unknown")) continue;
        const first = this.sql.exec<{ body: string }>("SELECT body FROM comments WHERE thread_id = ? ORDER BY created_at ASC LIMIT 1", id).toArray()[0];
        orphaned.push({ threadId: id, ref: b.ref!, excerpt: excerpt(first?.body ?? "", 100) });
      }
    }
    this.broadcast({ type: "doc", version, summary: opts.summary, changed, by: opts.by, renames });
    finish();
    return { version, doc, added: d.added, changed: d.changed, removed, renames, warnings, unchanged: false, orphaned, openComments: this.openCount() };
  }

  // ---------- comments ----------

  private ensureComments() {
    if (this.commentsReady) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, ref TEXT NOT NULL, rel TEXT, version INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        resolved_by TEXT, resolved_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS threads_by_status ON threads (status, created_at);
      CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL, author_kind TEXT NOT NULL,
        author_key TEXT, body TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS comments_by_thread ON comments (thread_id, created_at);
    `);
    this.commentsReady = true;
  }

  private openCount(): number {
    if (!this.commentsReady) return 0;
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM threads WHERE status = 'open'").toArray()[0].n;
  }

  /** What a pinned ref points at in `doc` (default: the current one), following renames. */
  private targetOf(ref: string, doc: VectorDoc, ids: Set<string>, aliases?: Map<string, AliasRow>): RefTarget {
    const r = parseRef(ref);
    if (!r) return { status: "unknown", ref: null, message: `"${ref}" is not a ref` };
    // a ref inside a placed symbol (use/inner) lives or moves with its top-level use layer
    const top = refTop(r.id);
    if (ids.has(top)) {
      const problem = refProblem(doc, ref);
      return problem ? { status: "unknown", ref, message: problem } : { status: "ok", ref };
    }
    const a = aliases ? aliases.get(top) : this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE old_id = ?", top).toArray()[0];
    if (a?.new_id) {
      const now = formatRef(a.new_id + r.id.slice(top.length), r.instance, r.part, r.index);
      const problem = refProblem(doc, now);
      return problem ? { status: "unknown", ref: now, since: a.version, message: problem } : { status: "renamed", ref: now, since: a.version };
    }
    return a ? { status: "removed", ref: null, since: a.version } : { status: "removed", ref: null };
  }

  /** Every thread's target in `doc`, by thread id. */
  private targets(doc: VectorDoc): Map<string, RefTarget> {
    const aliases = new Map(this.sql.exec<AliasRow>("SELECT * FROM aliases").toArray().map((a) => [a.old_id, a]));
    const ids = new Set(allIds(doc));
    const out = new Map<string, RefTarget>();
    for (const r of this.sql.exec<{ id: string; ref: string }>("SELECT id, ref FROM threads").toArray()) out.set(r.id, this.targetOf(r.ref, doc, ids, aliases));
    return out;
  }

  private toThread(r: ThreadRow, comments: CommentRow[], target: RefTarget): Thread {
    return {
      id: r.id,
      anchor: { ref: r.ref, rel: r.rel ? (JSON.parse(r.rel) as [number, number]) : null, version: r.version },
      target,
      status: r.status,
      resolvedBy: r.resolved_by,
      resolvedAt: r.resolved_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      comments: comments.map((c) => ({ id: c.id, authorId: c.author_id, authorName: c.author_name, authorKind: c.author_kind, body: c.body, createdAt: c.created_at })),
    };
  }

  private thread(threadId: string): Thread {
    const r = this.commentsReady ? this.sql.exec<ThreadRow>("SELECT * FROM threads WHERE id = ?", threadId).toArray()[0] : undefined;
    if (!r) throw new ToolError(`Comment ${threadId} not found in this doc.`);
    const doc = this.docAt(this.version())!.doc;
    return this.toThread(r, this.sql.exec<CommentRow>("SELECT * FROM comments WHERE thread_id = ? ORDER BY created_at ASC", threadId).toArray(), this.targetOf(r.ref, doc, new Set(allIds(doc))));
  }

  /** Threads oldest first. Reads never create the comment tables. */
  async listThreads(filter: { status?: ThreadStatus } = {}): Promise<Thread[]> {
    this.requireDoc();
    if (!this.commentsReady) return [];
    const rows = filter.status
      ? this.sql.exec<ThreadRow>("SELECT * FROM threads WHERE status = ? ORDER BY created_at ASC", filter.status).toArray()
      : this.sql.exec<ThreadRow>("SELECT * FROM threads ORDER BY created_at ASC").toArray();
    if (!rows.length) return [];
    const byThread = new Map<string, CommentRow[]>();
    for (const c of this.sql.exec<CommentRow>("SELECT * FROM comments ORDER BY created_at ASC").toArray()) {
      if (!byThread.has(c.thread_id)) byThread.set(c.thread_id, []);
      byThread.get(c.thread_id)!.push(c);
    }
    const targets = this.targets(this.docAt(this.version())!.doc);
    return rows.map((r) => this.toThread(r, byThread.get(r.id) ?? [], targets.get(r.id)!));
  }

  async getThread(threadId: string): Promise<Thread> {
    this.requireDoc();
    return this.thread(threadId);
  }

  private async insertComment(threadId: string, body: string, author: CommentAuthor, now: number) {
    const key = author.kind === "person" && author.secret ? await keyHash(author.secret) : null;
    this.sql.exec(
      "INSERT INTO comments (id, thread_id, author_id, author_name, author_kind, author_key, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      newCommentId(), threadId, author.id, author.name, author.kind, key, body, now,
    );
  }

  /** Start a thread pinned to a ref (an artboard for a point on it) as it was at `version`. Anchor and glyph numbers are checked by the Worker, which has the render. */
  async createThread(input: { ref: string; rel?: unknown; version?: number; body: string; author: CommentAuthor }): Promise<Thread> {
    this.requireDoc();
    const body = cleanBody(input.body);
    const author = cleanAuthor(input.author);
    const version = input.version ?? this.version();
    const at = this.docAt(version);
    if (!at) throw new ToolError(`Version ${version} not found: this doc is at v${this.version()}.`);
    const ref = String(input.ref ?? "").trim();
    const problem = refProblem(at.doc, ref);
    if (problem) throw new ToolError(`Can't pin a comment to "${ref}": ${problem} in v${version}.`);
    this.ensureComments();
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM threads").toArray()[0].n;
    if (count >= LIMITS_COLLAB.threads) throw new ToolError(`This doc has reached ${LIMITS_COLLAB.threads} comment threads. Delete some resolved ones first.`);
    const rel = cleanRel(input.rel);
    const now = Date.now();
    const id = newThreadId();
    this.sql.exec(
      "INSERT INTO threads (id, ref, rel, version, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?)",
      id, ref, rel && JSON.stringify(rel), version, now, now,
    );
    await this.insertComment(id, body, author, now);
    const thread = this.thread(id);
    this.broadcast({ type: "thread", thread });
    return thread;
  }

  /** Reply to a thread. A reply on a resolved thread reopens it: someone still has something to say. */
  async reply(threadId: string, rawBody: string, rawAuthor: CommentAuthor): Promise<Thread> {
    this.requireDoc();
    const body = cleanBody(rawBody);
    const author = cleanAuthor(rawAuthor);
    const t = this.thread(threadId);
    if (t.comments.length >= LIMITS_COLLAB.repliesPerThread) throw new ToolError(`This thread has reached ${LIMITS_COLLAB.repliesPerThread} replies. Start a new one.`);
    const now = Date.now();
    await this.insertComment(threadId, body, author, now);
    this.sql.exec("UPDATE threads SET status = 'open', resolved_by = NULL, resolved_at = NULL, updated_at = ? WHERE id = ?", now, threadId);
    const thread = this.thread(threadId);
    this.broadcast({ type: "thread", thread });
    return thread;
  }

  /** Resolve or reopen. Anyone with the link can, as in other design tools. */
  async setThreadStatus(threadId: string, status: ThreadStatus, byName: string): Promise<Thread> {
    this.requireDoc();
    this.thread(threadId);
    const now = Date.now();
    if (status === "resolved") {
      this.sql.exec("UPDATE threads SET status = 'resolved', resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?", cleanName(byName) || "Someone", now, now, threadId);
    } else {
      this.sql.exec("UPDATE threads SET status = 'open', resolved_by = NULL, resolved_at = NULL, updated_at = ? WHERE id = ?", now, threadId);
    }
    const thread = this.thread(threadId);
    this.broadcast({ type: "thread", thread });
    return thread;
  }

  /** Delete your own comment (the browser that wrote it). The thread goes with its last comment. */
  async deleteComment(threadId: string, commentId: string, secret?: string): Promise<Thread | null> {
    this.requireDoc();
    this.thread(threadId);
    const c = this.sql.exec<CommentRow>("SELECT * FROM comments WHERE id = ? AND thread_id = ?", commentId, threadId).toArray()[0];
    if (!c) throw new ToolError(`Comment ${commentId} not found in this thread.`);
    if (!c.author_key || !secret || c.author_key !== (await keyHash(secret))) throw new ToolError("That comment was written in another browser. Only its author can delete it.");
    this.sql.exec("DELETE FROM comments WHERE id = ?", commentId);
    const left = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM comments WHERE thread_id = ?", threadId).toArray()[0].n;
    if (!left) {
      this.sql.exec("DELETE FROM threads WHERE id = ?", threadId);
      this.broadcast({ type: "thread-deleted", id: threadId });
      return null;
    }
    this.sql.exec("UPDATE threads SET updated_at = ? WHERE id = ?", Date.now(), threadId);
    const thread = this.thread(threadId);
    this.broadcast({ type: "thread", thread });
    return thread;
  }

  // ---------- notes (one markdown doc per artboard) ----------

  private ensureNotes() {
    if (this.notesReady) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        artboard TEXT PRIMARY KEY, body TEXT NOT NULL, version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_by_kind TEXT NOT NULL
      );
    `);
    this.notesReady = true;
  }

  private notes(artboard: string): ArtboardNotes {
    const r = this.notesReady ? this.sql.exec<NotesRow>("SELECT * FROM notes WHERE artboard = ?", artboard).toArray()[0] : undefined;
    return r
      ? { artboard, body: r.body, version: r.version, updatedAt: r.updated_at, updatedBy: r.updated_by, updatedByKind: r.updated_by_kind }
      : { artboard, body: "", version: 0, updatedAt: null, updatedBy: null, updatedByKind: null };
  }

  /** Notes for every artboard in the current doc (version 0 where there are none). Reads never create the table. */
  async listNotes(): Promise<ArtboardNotes[]> {
    this.requireDoc();
    return this.docAt(this.version())!.doc.artboards.map((a) => this.notes(a.id));
  }

  async getNotes(artboard: string): Promise<ArtboardNotes> {
    this.requireDoc();
    return this.notes(artboard);
  }

  /** Replace an artboard's notes. No claim needed: notes are shared, and base_version keeps one editor from overwriting another. */
  async writeNotes(input: { artboard: string; body: string; baseVersion?: number; by: { name: string; kind: AuthorKind } }): Promise<ArtboardNotes> {
    this.requireDoc();
    const doc = this.docAt(this.version())!.doc;
    if (!findArtboard(doc, input.artboard)) {
      throw new ToolError(`Artboard "${input.artboard}" not found${doc.artboards.length ? ` (artboards: ${doc.artboards.map((a) => a.id).join(", ")})` : ""}.`);
    }
    const body = (input.body ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (body.length > LIMITS_COLLAB.notesChars) throw new ToolError(`Notes too large: ${body.length} characters (limit ${LIMITS_COLLAB.notesChars}).`);
    const cur = this.notes(input.artboard);
    if (input.baseVersion !== undefined && input.baseVersion !== cur.version) {
      throw new ToolError(
        `Version conflict: the notes on "${input.artboard}" are at v${cur.version}${cur.updatedBy ? ` (last edited by ${cur.updatedBy})` : ""}, you edited v${input.baseVersion}. Read them again and reapply your change.`,
      );
    }
    if (body === cur.body) return cur;
    this.ensureNotes();
    this.sql.exec(
      `INSERT INTO notes (artboard, body, version, updated_at, updated_by, updated_by_kind) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(artboard) DO UPDATE SET body = excluded.body, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by, updated_by_kind = excluded.updated_by_kind`,
      input.artboard, body, cur.version + 1, Date.now(), cleanName(input.by.name) || "Someone", input.by.kind === "agent" ? "agent" : "person",
    );
    const notes = this.notes(input.artboard);
    this.broadcast({ type: "notes", notes });
    return notes;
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
