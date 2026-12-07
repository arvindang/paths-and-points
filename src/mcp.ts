import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Env } from "./index.ts";
import { links, newDocId, parseLink } from "./ids.ts";
import { clientFromUserAgent, countryOf, track } from "./analytics.ts";
import { type Alias, type CommentAuthor, type CommitResult, ToolError, checkDoc } from "./doc-file.ts";
import type { ArtboardNotes, Thread } from "./collab.ts";
import { type VectorDoc, formatRef, parseRef, refTop, schemaDoc } from "./schema.ts";
import { type EditOp, allIds, didYouMean, findLayer, layerAt, refProblem } from "./tree.ts";
import type { LayerFacts, Rendered } from "./render.ts";
import { type Box, unionBox } from "./geometry.ts";
import { embedAssets, fetchImage, rasterize, renderFor, storeImage, toBase64 } from "./built.ts";
import { searchFamilies } from "./fonts.ts";

/** The whole contract is structural. It says how docs, ids and links work, never what a design should look like. */
export const CONTRACT = `Paths & Points is a vector canvas. You draw by writing a declarative layer document in JSON (shapes, paths, type, groups, repeats); the person watches it render live in their browser and sends you links that point at artboards, layers, single anchor points or single glyphs.

The contract (structural only, the design itself is yours):
1. A doc is one JSON document: {"units":"px","swatches":{…},"fonts":{…},"artboards":[{"id","size":[w,h],"layers":[…]}]}. Layers paint in list order, first at the back. Text is set from real font outlines and drawn as paths, so what you get back is exact.
2. Every artboard and layer has an id you choose: a lowercase slug that says what it is (sun, horizon, title, ray). Not its type alone (ellipse-3) and not its history (title-v2). Ids are the addresses people link to, unique across the doc.
3. Ids are stable. Never renumber or rename to tidy up. When you rewrite the whole doc, keep the id of every layer that is still the same thing. Rename only when a layer's meaning changes, with edit_layers op "rename" (or renames on write_doc): old links then follow it.
4. A link like <origin>/d/<doc>#title.glyph:3,horizon points at things: a bare id is a whole layer or artboard, rays:7 is the 7th instance of a repeat, horizon.anchor:4 is the 4th anchor point of a shape or path, title.glyph:3 is the glyph at the 3rd visible character of a text layer (whitespace skipped; a ligature is one glyph, numbered by its first character). badge/label is the layer "label" inside the symbol that the use layer "badge" places. Refs are comma-separated; ?v=<n> is the version the person was looking at.
5. When a message has a link with #refs, call resolve on it before changing anything. It says what each ref is: the layer's JSON, its measured bounds, anchors or glyphs, what draws it and what it contains, and whether it changed since the person looked.
6. Edit only what's linked. Change the referenced layers with edit_layers (a glyph is changed through its text layer's glyphs; an anchor through its path's d or its shape's parameters; a layer inside a placed symbol through the symbol, which changes every use, or through that use's overrides for one instance) and leave everything else as it is. write_doc replaces the whole doc: use it for a new design or when the person asks for a broad change.
7. Look at your work. render returns the artboard as an image (or a close-up of some refs). Render after every substantial change and fix what you see before you report back.

Comments: people pin comment threads to artboards, layers, instances, anchors or glyphs in the viewer. get_doc lists the open ones. Call resolve on a comment link (…?c=<id>): it returns the thread, what it's pinned to now (renames are followed) and the pinned ref's facts. When you've addressed one, reply with what you changed and resolve it with comment; if it needs the person's call, reply and leave it open. comment can also start a thread on a ref, to ask the person something about it. A write that removes something with an open comment warns you.

Notes: each artboard has one markdown notes doc that people and agents both edit. It holds what the drawing can't show: the brief, constraints, decisions and open questions. Never a description of the layers; the doc already says that. get_doc returns the notes; write_notes replaces one artboard's (send the whole doc with the base_version you read). Read them before changing a design, keep what people wrote, and point at things with [text](#<ref>), e.g. [the O](#title.glyph:2).

Workflow: get_doc first. To change a doc: start_edit (claims it for 10 minutes; the viewer shows your task and highlights the refs you name) → edit_layers or write_doc with the lock and the base_version it returned. A write is rejected if the doc is invalid (the error lists every problem) or someone saved after your base_version; nothing is applied in either case. Render warnings (a font that didn't load, a missing glyph, a layer off the artboard) come back with each save. find_fonts lists Google Fonts families with their weights and variable axes. add_image uploads a PNG or JPEG and returns the src for an image layer.

Document format:
${schemaDoc()}`;

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });
type ToolResult = ReturnType<typeof text> | { content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] };

interface ToolEvent { docId?: string; detail?: string; size?: number; warnings?: number }

/** Errors grouped by cause, so a report can tell conflicts from bad links. Keep error wording in step with this. */
export const errorKind = (message: string) =>
  /didn't pass its lock/i.test(message) ? "no_lock"
  : /being edited by another session|version conflict/i.test(message) ? "conflict"
  : /couldn't read|no refs in that link|pass a comment link|pin a new comment/i.test(message) ? "bad_link"
  : /^invalid (doc|edit)/i.test(message) ? "invalid"
  : /too large/i.test(message) ? "too_large"
  : /not found/i.test(message) ? "not_found"
  : "error";

const iso = (ms: number | null) => new Date(ms ?? 0).toISOString();

/** A short label for who's commenting, from the client's User-Agent. */
const agentName = (client: string) =>
  /claude/.test(client) ? "Claude" : /cursor/.test(client) ? "Cursor" : /codex|openai/.test(client) ? "Codex" : /gemini/.test(client) ? "Gemini" : "Agent";
const excerpt = (text: string, n = 160) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** Refs the notes point at with [text](#ref) or [text](#a,b), in order, once each. */
const noteRefs = (markdown: string) => [
  ...new Set([...markdown.matchAll(/\]\(#([^)\s]+)\)/g)].flatMap((m) => m[1].split(",").map((r) => r.trim()).filter(Boolean))),
];
const ANCHOR_CAP = 64;

/** One line per layer, in paint order: what get_doc and writes return for orientation. */
function layerIndex(doc: VectorDoc, r: Rendered) {
  return doc.artboards.map((ab) => ({
    id: ab.id,
    ...(ab.name ? { name: ab.name } : {}),
    size: ab.size,
    layers: ab.layers.map((l) => {
      const f = r.facts[l.id];
      return {
        id: l.id,
        type: l.type,
        ...(f?.symbol ? { symbol: f.symbol } : {}),
        ...(f?.in ? { in: f.in } : {}),
        ...(f?.contains ? { contains: f.contains } : {}),
        bounds: f?.bounds ?? null,
        ...(l.hidden ? { hidden: true } : {}),
        ...(f?.glyphs ? { glyphs: f.glyphs.length } : {}),
        ...(f?.anchors ? { anchors: f.anchors.length } : {}),
      };
    }),
  }));
}

/** What a ref is, measured. Layer facts are trimmed so a long path doesn't flood the reply. */
function refFacts(doc: VectorDoc, r: Rendered, ref: string): { ok: true; out: Record<string, unknown> } | { ok: false; message: string } {
  const p = parseRef(ref)!;
  const f = r.facts[p.id];
  if (!f) return { ok: false, message: `"${p.id}" isn't drawn in any artboard` };
  if (f.kind === "artboard") {
    const ab = doc.artboards.find((a) => a.id === p.id)!;
    return { ok: true, out: { kind: "artboard", size: ab.size, ...(ab.background ? { background: ab.background } : {}), contains: f.contains, layers: ab.layers.length } };
  }
  const loc = layerAt(doc, p.id)!;
  const layer = loc.layer;
  const inSymbol = loc.symbol ? { symbol: loc.symbol, placed_by: loc.use, edits: `change it in symbol "${loc.symbol}" (edit_layers op symbol: every use changes) or for this use only with ${loc.use}'s overrides` } : {};
  if (p.instance) {
    const inst = f.instances?.[p.instance - 1];
    return { ok: true, out: { kind: "instance", of: p.id, instance: p.instance, bounds: inst?.bounds ?? null, repeats: (layer as { of: string }).of, ...inSymbol } };
  }
  if (p.part === "anchor") {
    const a = f.anchors?.[p.index! - 1];
    if (!a) return { ok: false, message: `"${p.id}" has ${f.anchors?.length ?? 0} anchors` };
    return { ok: true, out: { kind: "anchor", layer: p.id, type: layer.type, n: p.index, at: a.at, ...(a.in ? { handle_in: a.in } : {}), ...(a.out ? { handle_out: a.out } : {}), subpath: a.subpath, of: f.anchors!.length, ...inSymbol } };
  }
  if (p.part === "glyph") {
    // glyph numbers count visible characters; a ligature covers the numbers of all its characters
    const g = f.glyphs?.find((x) => x.n === p.index) ?? f.glyphs?.find((x) => p.index! > x.n && p.index! < x.n + [...x.chars].length);
    if (!g) return { ok: false, message: `"${p.id}" has no glyph ${p.index} (glyphs: ${f.glyphs?.map((x) => x.n).join(", ") || "none"})` };
    const o = layer.type === "text" ? layer.glyphs?.[String(g.n)] : undefined;
    return { ok: true, out: { kind: "glyph", layer: p.id, n: g.n, chars: g.chars, ...(g.n !== p.index ? { note: `character ${p.index} is part of glyph ${g.n}, the ligature "${g.chars}"` } : {}), line: g.line, bounds: g.bounds, font: f.text?.font, size: layer.type === "text" ? layer.size : undefined, ...(o ? { override: o } : {}), of: f.glyphs!.length, ...inSymbol } };
  }
  const { anchors, glyphs, ...rest } = f as LayerFacts;
  return {
    ok: true,
    out: {
      ...rest,
      kind: "layer",
      ...(anchors ? { anchors: anchors.slice(0, ANCHOR_CAP), ...(anchors.length > ANCHOR_CAP ? { anchors_total: anchors.length } : {}) } : {}),
      ...(glyphs ? { glyphs: glyphs.slice(0, 200) } : {}),
      source: layer,
      ...inSymbol,
    },
  };
}

function buildServer(env: Env, request: Request, ctx: ExecutionContext) {
  const origin = new URL(request.url).origin;
  const client = clientFromUserAgent(request.headers.get("User-Agent"));
  const country = countryOf(request);
  const by = `agent:${client}`;
  const L = links(origin);
  const server = new McpServer({ name: "paths-and-points", version: "0.1.0" }, { instructions: CONTRACT });

  const stubFor = (docId: string) => env.DOCS.get(env.DOCS.idFromName(docId));
  const parse = (link: string) => {
    const p = parseLink(link);
    if (!p) throw new ToolError(`Couldn't read "${link}" as a Paths & Points link. Expected ${origin}/d/<doc>[#<layer>[.glyph:<n>|.anchor:<n>],…].`);
    return p;
  };

  const wrap =
    <A,>(tool: string, fn: (args: A, ev: ToolEvent) => Promise<ToolResult>) =>
    async (args: A) => {
      const started = Date.now();
      const link = (args as { link?: unknown }).link;
      const ev: ToolEvent = { docId: typeof link === "string" ? parseLink(link)?.docId : undefined };
      const report = (detail: string) => ctx.waitUntil(track(env, { event: "tool", name: tool, actor: client, country, ms: Date.now() - started, ...ev, detail }));
      try {
        const result = await fn(args, ev);
        report(ev.detail ?? "ok");
        return result as ReturnType<typeof text>;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        report(errorKind(message));
        return fail(message);
      }
    };

  /** What every write returns: the new version, what changed, render warnings, and where the touched layers landed. */
  const saved = async (docId: string, res: unknown, ev: ToolEvent) => {
    const r = res as CommitResult;
    const rendered = await renderFor(docId, r.version, r.doc);
    const orphans = r.orphaned.map(
      (o) =>
        `This write removed ${o.ref}, which has an open comment (${L.comment(docId, o.threadId)}): "${o.excerpt}". If that was the fix, reply and resolve it with comment; otherwise put it back (or rename instead of removing) so the comment stays pinned.`,
    );
    const warnings = [...orphans, ...r.warnings, ...rendered.warnings];
    ev.warnings = warnings.length;
    const ids = [...r.added, ...r.changed].filter((id) => rendered.facts[id]);
    return text({
      saved: {
        doc_link: L.doc(docId),
        version: r.version,
        ...(r.added.length ? { added: r.added } : {}),
        ...(r.changed.length ? { changed: r.changed } : {}),
        ...(r.removed.length ? { removed: r.removed } : {}),
        ...(Object.keys(r.renames).length ? { renamed: r.renames } : {}),
      },
      warnings: warnings.length ? warnings : "none",
      ...(ids.length
        ? {
            touched: ids.slice(0, 30).map((id) => {
              const f = rendered.facts[id];
              return { ref: id, type: f.type, bounds: f.bounds, ...(f.in ? { in: f.in } : {}), ...(f.text ? { lines: f.text.lines } : {}) };
            }),
          }
        : {}),
      ...(r.openComments
        ? { open_comments: `${r.openComments} open on this doc. Reply to and resolve the ones this change addresses (resolve the comment link, then comment).` }
        : {}),
      next: "render to look at the result.",
    });
  };

  const agent: CommentAuthor = { id: `agent-${client.replace(/[^a-z0-9_-]/g, "").slice(0, 40) || "unknown"}`, name: agentName(client), kind: "agent" };

  /** Notes refs that don't resolve as written in the current doc: renamed, removed or unknown. */
  const staleRefs = async (stub: ReturnType<typeof stubFor>, doc: VectorDoc, refs: string[]) => {
    const live = new Set(allIds(doc));
    const parsed = refs.map((raw) => ({ raw, ref: parseRef(raw) }));
    const aliases: Record<string, Alias> = await stub.lookupAliases(parsed.filter((x) => x.ref && !live.has(x.ref.id)).map((x) => x.ref!.id));
    const out: string[] = [];
    for (const { raw, ref } of parsed) {
      if (!ref) out.push(`#${raw} is not a ref`);
      else if (live.has(ref.id)) {
        const problem = refProblem(doc, raw);
        if (problem) out.push(`#${raw}: ${problem}`);
      } else if (aliases[ref.id]?.newId) out.push(`#${raw} was renamed to ${formatRef(aliases[ref.id].newId!, ref.instance, ref.part, ref.index)} in v${aliases[ref.id].version}`);
      else if (aliases[ref.id]) out.push(`#${raw} was removed in v${aliases[ref.id].version}`);
      else out.push(`#${raw} isn't an artboard or layer in this doc`);
    }
    return out;
  };

  /** get_doc's notes block: artboards that have notes, plus a hint for the rest. */
  const notesOut = async (stub: ReturnType<typeof stubFor>, doc: VectorDoc, all: ArtboardNotes[]) => {
    const some = all.filter((n) => n.version > 0);
    const out = await Promise.all(
      some.map(async (n) => {
        const stale = await staleRefs(stub, doc, noteRefs(n.body));
        return { artboard: n.artboard, markdown: n.body, version: n.version, updated_by: n.updatedBy, updated_at: iso(n.updatedAt), ...(stale.length ? { stale_refs: stale } : {}) };
      }),
    );
    const none = all.filter((n) => !n.version).map((n) => n.artboard);
    return { artboards: out, ...(none.length ? { without_notes: none, note: "write_notes with base_version 0 to start an artboard's notes." } : {}) };
  };

  /** A thread as the agent reads it: what it's pinned to now, where on it, and the conversation. */
  const commentOut = (docId: string, t: Thread) => ({
    id: t.id,
    link: L.comment(docId, t.id),
    status: t.status,
    pinned_to: {
      ref: t.anchor.ref,
      status: t.target.status,
      ...(t.target.ref && t.target.ref !== t.anchor.ref ? { now: t.target.ref } : {}),
      ...(t.target.since !== undefined ? { since: t.target.since } : {}),
      ...(t.target.message ? { message: t.target.message } : {}),
      ...(t.anchor.rel ? { at: t.anchor.rel, at_means: "fraction of the ref's bounds, [0,0] top-left" } : {}),
    },
    seen_version: t.anchor.version,
    comments: t.comments.map((c) => ({ by: c.authorName, ...(c.authorKind === "agent" ? { agent: true } : {}), at: iso(c.createdAt), text: c.body })),
    ...(t.status === "resolved" ? { resolved_by: t.resolvedBy, resolved_at: iso(t.resolvedAt) } : {}),
  });

  /** One line per open thread, for get_doc. */
  const threadBrief = (docId: string, t: Thread) => ({
    link: L.comment(docId, t.id),
    pinned_to: t.anchor.ref,
    ...(t.target.status === "renamed" ? { now: t.target.ref } : {}),
    ...(t.target.status === "removed" ? { removed: true } : {}),
    ...(t.target.status === "unknown" ? { detached: t.target.message } : {}),
    by: t.comments[0]?.authorName,
    text: excerpt(t.comments[0]?.body ?? ""),
    ...(t.comments.length > 1 ? { replies: t.comments.length - 1 } : {}),
  });

  // ---------- shared input shapes ----------

  const Link = z.string().describe("Any Paths & Points link for the doc, e.g. <origin>/d/<doc>#title");
  // Light on purpose: validate() gives exact errors, and a full schema in every listing costs tokens.
  const LayerIn = z.looseObject({ id: z.string(), type: z.string() }).describe('A layer, e.g. {"id":"sun","type":"ellipse","center":[600,500],"radius":220,"fill":"sun"}');
  const ArtboardIn = z.looseObject({ id: z.string(), size: z.array(z.number()), layers: z.array(LayerIn) });
  const DocIn = z.looseObject({ artboards: z.array(ArtboardIn) }).describe('The whole doc: {"units":"px","swatches"?,"fonts"?,"artboards":[{"id","size":[w,h],"layers":[…]}]}');
  const Lock = z.string().optional().describe("Lock from start_edit. Required while the doc is claimed");
  const BaseVersion = z.number().int().min(0).optional().describe("Doc version you edited; rejects the write if someone saved since");
  const Summary = z.string().max(200).optional().describe("What changed, in a few words");
  const KeepClaim = z.boolean().optional().describe("Keep your claim after saving (e.g. to fix warnings in another call). Default false");

  server.registerTool(
    "create_doc",
    {
      title: "Create doc",
      description: "Create a new vector doc and return its link. Share the link with the person so they can watch it render. Pass doc to write the first version in the same call; it's rejected (and nothing is created) if it's invalid.",
      inputSchema: { name: z.string().min(1).max(120).describe("Human name, e.g. 'Solstice poster'"), doc: DocIn.optional() },
    },
    wrap("create_doc", async (args: { name: string; doc?: unknown }, ev) => {
      const a = args as { name: string; doc?: VectorDoc };
      if (a.doc) checkDoc(a.doc);
      const id = newDocId();
      ev.docId = id;
      ev.detail = a.doc ? "with_doc" : "empty";
      const state = await stubFor(id).init(id, a.name, a.doc, by);
      if (!a.doc) return text({ doc_link: L.doc(id), name: a.name, version: state.version, schema: schemaDoc(), next: "Share doc_link with the person. Write the first version with write_doc." });
      const first = state.doc as VectorDoc;
      const r = await renderFor(id, state.version, first);
      ev.warnings = r.warnings.length;
      return text({ doc_link: L.doc(id), name: a.name, version: state.version, warnings: r.warnings.length ? r.warnings : "none", artboards: layerIndex(first, r), next: "Share doc_link with the person, then render to look at it." });
    }),
  );

  server.registerTool(
    "get_doc",
    {
      title: "Get doc",
      description: "Read a doc: its JSON, a layer index per artboard (paint order, what each layer draws through or contains, measured bounds), render warnings, recent history, open comments and each artboard's notes. Call this before editing. Pass version to read an older one (every version is kept).",
      inputSchema: { link: Link, version: z.number().int().min(0).optional().describe("Read this older version instead of the current one") },
      annotations: { readOnlyHint: true },
    },
    wrap("get_doc", async (a: { link: string; version?: number }, ev) => {
      const { docId, refs, commentId } = parse(a.link);
      const stub = stubFor(docId);
      const state = await stub.getState();
      const t = (await stub.getDoc(a.version)) as unknown as { version: number; doc: VectorDoc };
      if (a.version !== undefined) ev.detail = "old_version";
      const r = await renderFor(docId, t.version, t.doc);
      const [history, open, notes] = await Promise.all([stub.listVersions(10), stub.listThreads({ status: "open" }), stub.listNotes()]);
      const empty = t.doc.artboards.length === 0;
      return text({
        doc: {
          name: state.name,
          link: L.doc(docId),
          version: t.version,
          ...(t.version !== state.version ? { current_version: state.version } : {}),
          status: state.status,
          ...(state.task ? { working_on: state.task } : {}),
        },
        artboards: layerIndex(t.doc, r),
        warnings: r.warnings.length ? r.warnings : "none",
        history: history.map((h) => ({ version: h.version, summary: h.summary, by: h.by, at: iso(h.at) })),
        ...((open as Thread[]).length
          ? {
              open_comments: {
                count: (open as Thread[]).length,
                threads: (open as Thread[]).slice(0, 20).map((th) => threadBrief(docId, th)),
                next: "resolve a comment link for the whole thread and what it points at now; when you've addressed one, reply and resolve it with comment.",
              },
            }
          : {}),
        notes: await notesOut(stub, state.doc as VectorDoc, notes as ArtboardNotes[]),
        ...(commentId ? { comment_in_link: "This link points at a comment: call resolve with it." } : {}),
        ...(refs.length ? { refs_in_link: `This link points at ${refs.join(", ")}: call resolve with it.` } : {}),
        ...(empty ? { schema: schemaDoc(), next: "The doc is empty. Write the first version with write_doc." } : {}),
        json: t.doc,
      });
    }),
  );

  server.registerTool(
    "resolve",
    {
      title: "Resolve refs",
      description:
        "Say exactly what a link's #refs point at. For each ref: whether it's live, renamed (and what it is now) or removed; the layer's JSON; measured facts from the render (bounds, area, anchor points with handles, text lines and widths, glyph bounds, the font actually used); what draws it and what it contains; and, with ?v=<n> in the link, whether it changed since the person looked. Call this before editing anything a person linked. A comment link (…?c=<id>) returns the whole thread too: what it's pinned to now (following renames) and every reply.",
      inputSchema: {
        link: z.string().describe("Doc link with #<ref>,<ref>…, or a comment link (…?c=<id>), e.g. <origin>/d/<doc>?v=4#title.glyph:3,sun"),
        refs: z.array(z.string()).max(50).optional().describe("Refs to resolve as well as (or instead of) the link's #fragment"),
      },
      annotations: { readOnlyHint: true },
    },
    wrap("resolve", async (a: { link: string; refs?: string[] }, ev) => {
      const p = parse(a.link);
      const stub = stubFor(p.docId);
      const thread = p.commentId ? ((await stub.getThread(p.commentId)) as Thread) : null;
      if (thread && p.version === undefined) p.version = thread.anchor.version;
      const refs = [...new Set([...(thread ? [thread.anchor.ref] : []), ...p.refs, ...(a.refs ?? [])])];
      if (!refs.length) throw new ToolError("No refs in that link. Pass a link ending in #<layer> (or #<layer>.glyph:<n>, #<layer>.anchor:<n>; comma-separate several), or pass refs.");
      const state = await stub.getState();
      const doc = state.doc as VectorDoc;
      const r = await renderFor(p.docId, state.version, doc);
      const live = new Set(allIds(doc));
      const parsed = refs.map((raw) => ({ raw, ref: parseRef(raw) }));
      const aliases: Record<string, Alias> = await stub.lookupAliases(parsed.filter((x) => x.ref && !live.has(refTop(x.ref.id))).map((x) => refTop(x.ref!.id)));
      const changed = p.version !== undefined ? await stub.changedSince(p.version) : undefined;
      const changedSince = (id: string) => (changed === undefined ? {} : { changed_since_seen: changed === null ? "unknown" : changed.includes(id) });
      const scope = new Set<string>();
      let misses = 0;
      const out = parsed.map(({ raw, ref }) => {
        if (!ref) {
          misses++;
          return { ref: raw, status: "unknown", message: `"${raw}" is not a ref (expected layer, layer:n, layer.anchor:k or text.glyph:k)` };
        }
        let id = ref.id, now: string | undefined, renamedIn: number | undefined;
        const top = refTop(id);
        if (!live.has(top)) {
          const al = aliases[top];
          if (al && al.newId === null) {
            misses++;
            return { ref: raw, status: "removed", removed_in: al.version, was: al.was, ...changedSince(top) };
          }
          if (!al) {
            misses++;
            return { ref: raw, status: "unknown", message: `No artboard or layer "${top}" in this doc.`, did_you_mean: didYouMean(doc, top) };
          }
          id = al.newId! + id.slice(top.length);
          now = formatRef(id, ref.instance, ref.part, ref.index);
          renamedIn = al.version;
        }
        const target = now ?? raw;
        const problem = refProblem(doc, target);
        if (problem) {
          misses++;
          return { ref: raw, status: "unknown", ...(now ? { now } : {}), message: problem };
        }
        const f = refFacts(doc, r, target);
        if (!f.ok) {
          misses++;
          return { ref: raw, status: "unknown", ...(now ? { now } : {}), message: f.message };
        }
        scope.add(refTop(id));
        return { ref: raw, status: now ? "renamed" : "ok", ...(now ? { now, renamed_in: renamedIn } : {}), ...f.out, ...changedSince(refTop(id)) };
      });
      ev.size = refs.length;
      ev.warnings = misses;
      ev.detail = thread ? "comment" : misses ? "unknown_ref" : refs.some((x) => x.includes(".glyph")) ? "glyph" : refs.some((x) => x.includes(".anchor")) ? "anchor" : "layer";
      return text({
        doc: { name: state.name, link: L.doc(p.docId), version: state.version, status: state.status, ...(state.task ? { working_on: state.task } : {}) },
        ...(p.version !== undefined ? { seen_version: p.version } : {}),
        ...(thread ? { comment: commentOut(p.docId, thread) } : {}),
        refs: out,
        edit_scope: [...scope],
        next: thread
          ? "Address the comment by changing edit_scope (start_edit → edit_layers), then reply with what you changed and resolve it with comment. If it needs the person's call, reply and leave it open."
          : scope.size
          ? "Change only the edit_scope layers with edit_layers (after start_edit), then render to check. Layers drawn through a group or repeat move with it."
          : "None of these refs are live. Check did_you_mean, or ask the person for a fresh link.",
      });
    }),
  );

  server.registerTool(
    "render",
    {
      title: "Render",
      description:
        "Look at the doc: returns an artboard as a PNG image. Pass refs to get a close-up of just those layers, glyphs or anchors (with some margin) instead of the whole artboard. Use it after every substantial change.",
      inputSchema: {
        link: Link,
        artboard: z.string().optional().describe("Artboard id; default the first one (or the one the refs are on)"),
        refs: z.array(z.string()).max(20).optional().describe("Zoom to these refs. Defaults to the link's #refs, if any"),
        size: z.number().int().min(128).max(2048).optional().describe("Longest side of the image in px. Default 1024"),
        version: z.number().int().min(0).optional().describe("Render this older version"),
      },
      annotations: { readOnlyHint: true },
    },
    wrap("render", async (a: { link: string; artboard?: string; refs?: string[]; size?: number; version?: number }, ev) => {
      const p = parse(a.link);
      const stub = stubFor(p.docId);
      const t = (await stub.getDoc(a.version)) as unknown as { version: number; doc: VectorDoc };
      const r = await renderFor(p.docId, t.version, t.doc);
      if (!r.artboards.length) throw new ToolError("This doc has no artboards yet; nothing to render. Write one with write_doc.");
      const refs = a.refs ?? p.refs;
      const boxes: Box[] = [];
      let abId = a.artboard;
      for (const raw of refs) {
        const problem = refProblem(t.doc, raw);
        if (problem) throw new ToolError(`Can't zoom to "${raw}": ${problem}.`);
        const f = refFacts(t.doc, r, raw);
        if (!f.ok) throw new ToolError(`Can't zoom to "${raw}": ${f.message}.`);
        const ref = parseRef(raw)!;
        const facts = r.facts[ref.id];
        abId ??= facts.artboard;
        if (facts.artboard !== abId) throw new ToolError(`"${raw}" is on artboard "${facts.artboard}", not "${abId}"; render one artboard at a time.`);
        const b = (f.out.bounds as Box | null | undefined) ?? (f.out.at ? { x: (f.out.at as number[])[0], y: (f.out.at as number[])[1], w: 0, h: 0 } : null);
        if (b) boxes.push(b);
      }
      const ab = abId ? r.artboards.find((x) => x.id === abId) : r.artboards[0];
      if (!ab) throw new ToolError(`No artboard "${abId}" (artboards: ${r.artboards.map((x) => x.id).join(", ")}).`);
      let svg = await embedAssets(ab.svg, p.docId), view: [number, number, number, number] = [0, 0, ab.size[0], ab.size[1]];
      const focus = unionBox(boxes);
      if (focus) {
        const pad = Math.max(16, 0.25 * Math.max(focus.w, focus.h));
        view = [focus.x - pad, focus.y - pad, focus.w + 2 * pad, focus.h + 2 * pad];
        svg = svg.replace(/^<svg ([^>]*?)viewBox="[^"]*" width="[^"]*" height="[^"]*"/, `<svg $1viewBox="${view.join(" ")}" width="${view[2]}" height="${view[3]}"`);
      }
      const longest = a.size ?? 1024;
      const png = await rasterize(svg, [view[2], view[3]], longest);
      ev.detail = focus ? "zoom" : "artboard";
      ev.size = png.length;
      const scale = longest / Math.max(view[2], view[3]);
      return {
        content: [
          { type: "image" as const, data: toBase64(png), mimeType: "image/png" },
          {
            type: "text" as const,
            text: JSON.stringify({
              artboard: ab.id,
              version: t.version,
              view: { x: Math.round(view[0]), y: Math.round(view[1]), w: Math.round(view[2]), h: Math.round(view[3]) },
              px_per_unit: Math.round(scale * 1000) / 1000,
              ...(r.warnings.length ? { warnings: r.warnings } : {}),
            }),
          },
        ],
      };
    }),
  );

  server.registerTool(
    "start_edit",
    {
      title: "Start edit",
      description:
        "Claim the doc before changing it. The viewer shows your task and highlights the refs you name until you save with edit_layers or write_doc (with the returned lock) or call release_edit. Claims expire after 10 minutes; pass your lock to renew one.",
      inputSchema: {
        link: Link,
        task: z.string().min(1).max(200).describe("Short description of what you're doing, shown in the viewer"),
        refs: z.array(z.string()).max(50).optional().describe("Layers you'll change; the viewer highlights them. Defaults to the link's #refs"),
        lock: z.string().optional().describe("Your lock, to renew a claim you already hold"),
      },
    },
    wrap("start_edit", async (a: { link: string; task: string; refs?: string[]; lock?: string }, ev) => {
      const p = parse(a.link);
      ev.detail = a.lock ? "renew" : "claim";
      const r = await stubFor(p.docId).startEdit({ task: a.task, scope: a.refs ?? p.refs, lock: a.lock });
      return text({
        doc_link: L.doc(p.docId),
        lock: r.lock,
        base_version: r.baseVersion,
        expires_at: iso(r.lockExpiresAt),
        next: "edit_layers or write_doc with this lock and base_version.",
      });
    }),
  );

  server.registerTool(
    "write_doc",
    {
      title: "Write doc",
      description:
        "Replace the whole doc; the viewer re-renders live. Use it for a new design or a broad change; for changes to linked layers use edit_layers. Keep every id that's still the same thing; pass renames for ids you renamed. Rejected (nothing saved) if the doc is invalid.",
      inputSchema: {
        link: Link,
        doc: DocIn,
        lock: Lock,
        base_version: BaseVersion,
        summary: Summary,
        renames: z.record(z.string(), z.string()).optional().describe("old id → new id for layers you renamed in this rewrite, so old links follow them"),
        keep_claim: KeepClaim,
      },
    },
    wrap("write_doc", async (args: { link: string; doc: unknown; lock?: string; base_version?: number; summary?: string; renames?: Record<string, string>; keep_claim?: boolean }, ev) => {
      const a = args as Omit<typeof args, "doc"> & { doc: VectorDoc };
      const p = parse(a.link);
      ev.size = JSON.stringify(a.doc).length;
      const r = await stubFor(p.docId).writeDoc({ doc: a.doc, lock: a.lock, baseVersion: a.base_version, summary: a.summary, renames: a.renames, keepClaim: a.keep_claim, by });
      ev.detail = r.unchanged ? "unchanged" : r.version === 1 ? "first" : "rewrite";
      return saved(p.docId, r, ev);
    }),
  );

  const Where = {
    artboard: z.string().optional().describe("Artboard to put it on. Required when the doc has several and after/before aren't given"),
    after: z.string().optional().describe("Put it just in front of this layer"),
    before: z.string().optional().describe("Put it just behind this layer"),
  };
  const Op = z.discriminatedUnion("op", [
    z.object({
      op: z.literal("update"),
      id: z.string().describe("Layer or artboard to change"),
      set: z.record(z.string(), z.unknown()).describe("Fields to change, as a JSON merge patch (null deletes a field). Can't change id or type"),
    }),
    z.object({ op: z.literal("replace"), id: z.string(), layer: LayerIn.describe("The whole new layer; its id must equal id (use to change type)") }),
    z.object({ op: z.literal("add"), layer: LayerIn, ...Where }),
    z.object({ op: z.literal("move"), id: z.string(), to: z.enum(["front", "back"]).optional().describe("Front or back of its artboard"), ...Where }),
    z.object({ op: z.literal("add_artboard"), artboard: ArtboardIn }),
    z.object({ op: z.literal("remove"), id: z.string() }),
    z.object({ op: z.literal("rename"), id: z.string(), to: z.string().describe("New id. Groups and repeats that draw it are rewritten, and old links follow it") }),
    z.object({
      op: z.literal("symbol"),
      name: z.string().describe("Symbol name (doc.symbols key)"),
      symbol: z.looseObject({ layers: z.array(LayerIn) }).nullable().optional().describe("The whole symbol {size?, layers}: creates or replaces it, and every use redraws. null deletes it"),
      to: z.string().optional().describe("Rename the symbol; every use is rewritten"),
    }),
  ]);

  server.registerTool(
    "edit_layers",
    {
      title: "Edit layers",
      description:
        "The scoped edit: change, add, move (restack), remove or rename specific layers or artboards by id, or create, replace, rename or delete a symbol, and leave the rest of the doc untouched. Ops apply in order and the result is validated once. All or nothing: any problem rejects the whole call. Returns what changed, render warnings and the touched layers' new bounds.",
      inputSchema: { link: Link, ops: z.array(Op).min(1).max(100), lock: Lock, base_version: BaseVersion, summary: Summary, keep_claim: KeepClaim },
    },
    wrap("edit_layers", async (args: { link: string; ops: unknown[]; lock?: string; base_version?: number; summary?: string; keep_claim?: boolean }, ev) => {
      const a = args as Omit<typeof args, "ops"> & { ops: EditOp[] };
      const p = parse(a.link);
      ev.size = a.ops.length;
      ev.detail = [...new Set(a.ops.map((o) => o.op))].sort().join("+");
      const r = await stubFor(p.docId).applyEdit({ ops: a.ops, lock: a.lock, baseVersion: a.base_version, summary: a.summary, keepClaim: a.keep_claim, by });
      return saved(p.docId, r, ev);
    }),
  );

  server.registerTool(
    "release_edit",
    { title: "Release edit", description: "Give up a claim from start_edit without saving.", inputSchema: { link: Link, lock: z.string() } },
    wrap("release_edit", async (a: { link: string; lock: string }) => {
      await stubFor(parse(a.link).docId).releaseEdit(a.lock);
      return text("Released.");
    }),
  );

  server.registerTool(
    "add_image",
    {
      title: "Add image",
      description:
        'Upload an image to the doc (PNG or JPEG, up to 8 MB) from a URL or base64 data, and get its src for an image layer: {"type":"image","at":[x,y],"size":[w,h],"src"}. The same bytes always get the same src. SVG is refused (draw it as path layers instead), and so is WebP for now (convert it first). Doesn\'t change the doc or need a lock.',
      inputSchema: {
        link: Link,
        url: z.string().optional().describe("http(s) URL of the image"),
        data: z.string().optional().describe("The image bytes as base64 (a data: URI works too)"),
      },
    },
    wrap("add_image", async (a: { link: string; url?: string; data?: string }, ev) => {
      const p = parse(a.link);
      if (!a.url === !a.data) throw new ToolError("Pass exactly one of url or data.");
      if (!(await stubFor(p.docId).exists())) throw new ToolError("Doc not found. Check the link, or create one with create_doc.");
      let bytes: Uint8Array;
      if (a.url) bytes = await fetchImage(a.url);
      else {
        const b64 = a.data!.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
        if (b64.length > 12 * 1048576) throw new ToolError("Image too large (limit 8 MB).");
        try {
          bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        } catch {
          throw new ToolError("data isn't valid base64.");
        }
      }
      const up = await storeImage(p.docId, bytes);
      ev.size = up.bytes;
      ev.detail = `${a.url ? "url" : "data"}_${up.type.slice(6)}`;
      return text({
        src: up.src,
        width: up.width,
        height: up.height,
        type: up.type,
        bytes: up.bytes,
        ...(up.existed ? { already_uploaded: true } : {}),
        layer: { type: "image", at: [0, 0], size: [up.width, up.height], src: up.src },
        next: "Place it with an image layer (write_doc, or edit_layers add) with an id of your own; size is the frame, fit (cover | contain | fill) and crop pick how the image fills it.",
      });
    }),
  );

  server.registerTool(
    "find_fonts",
    {
      title: "Find fonts",
      description: "Search the Google Fonts families text layers can use: name, category, weights, styles and, for variable families, their axes with ranges (use them in font.axes). Pass a name fragment, a category, or both.",
      inputSchema: {
        query: z.string().max(64).optional().describe("Part of a family name, e.g. 'grotesk'"),
        category: z.enum(["serif", "sans-serif", "display", "handwriting", "monospace"]).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    wrap("find_fonts", async (a: { query?: string; category?: string }, ev) => {
      const found = await searchFamilies(a.query ?? "", a.category);
      ev.size = found.length;
      return text({
        families: found.map((f) => ({ family: f.family, category: f.category, weights: f.weights, italic: f.styles.includes("italic"), ...(f.axes ? { axes: f.axes } : {}) })),
        ...(found.length ? {} : { next: "Nothing matched. Try a shorter fragment or a category." }),
      });
    }),
  );

  server.registerTool(
    "comment",
    {
      title: "Comment",
      description:
        "Comment threads, live in the viewer. With a comment link (…?c=<id>): text replies (a reply reopens a resolved thread), resolve: true resolves it, false reopens it; pass both to say what you changed and close it. With a doc link and a ref (the link's one #ref, or ref): starts a new thread pinned there (an artboard, layer, layer:n, layer.anchor:k or text.glyph:k), e.g. to ask the person about it.",
      inputSchema: {
        link: z.string().describe("Comment link <origin>/d/<doc>?c=<id>, or a doc link with the #ref to pin a new thread to"),
        text: z.string().max(4000).optional().describe("Your comment or reply. Plain text"),
        resolve: z.boolean().optional().describe("true resolves the thread, false reopens it"),
        ref: z.string().optional().describe("Ref to pin a new thread to, instead of the link's #ref"),
      },
    },
    wrap("comment", async ({ link, text: body, resolve, ref }: { link: string; text?: string; resolve?: boolean; ref?: string }, ev) => {
      const p = parse(link);
      const stub = stubFor(p.docId);
      const reply = !!body?.trim();
      if (!p.commentId) {
        const target = ref ?? (p.refs.length === 1 ? p.refs[0] : undefined);
        if (!target) throw new ToolError("To pin a new comment, pass a doc link with one #ref (or pass ref). To reply to or resolve a thread, pass a comment link (…?c=<id>).");
        if (!reply) throw new ToolError("A new comment needs text.");
        const state = await stub.getState();
        const doc = state.doc as VectorDoc;
        const problem = refProblem(doc, target);
        if (problem) throw new ToolError(`Can't pin a comment to "${target}": ${problem}.`);
        const f = refFacts(doc, await renderFor(p.docId, state.version, doc), target);
        if (!f.ok) throw new ToolError(`Can't pin a comment to "${target}": ${f.message}.`);
        const t = (await stub.createThread({ ref: target, version: state.version, body: body!, author: agent })) as Thread;
        ev.detail = "create";
        return text({ comment_link: L.comment(p.docId, t.id), pinned_to: t.anchor.ref, status: t.status, next: "The person sees it in the viewer. Read replies with resolve on the comment link." });
      }
      if (!reply && resolve === undefined) throw new ToolError("Pass text to reply, resolve to resolve or reopen, or both.");
      let thread = (reply ? await stub.reply(p.commentId, body!, agent) : await stub.getThread(p.commentId)) as Thread;
      if (resolve !== undefined) thread = (await stub.setThreadStatus(p.commentId, resolve ? "resolved" : "open", agent.name)) as Thread;
      ev.detail = reply ? (resolve ? "reply_resolve" : "reply") : resolve ? "resolve" : "reopen";
      return text({ comment_link: L.comment(p.docId, thread.id), status: thread.status, replies: thread.comments.length - 1 });
    }),
  );

  server.registerTool(
    "write_notes",
    {
      title: "Write notes",
      description:
        "Replace one artboard's notes: the markdown doc beside it that people and agents both edit. Send the whole document, not a diff. People edit notes in the viewer too, so read them with get_doc first, keep what they wrote, and pass base_version (0 for an artboard without notes); the write is rejected if someone saved since. No claim needed. Empty markdown clears them.",
      inputSchema: {
        link: Link,
        artboard: z.string().optional().describe("Artboard whose notes these are. Defaults to the only artboard, or the one the link's #ref is on"),
        markdown: z.string().max(20000).describe("The full notes, in markdown. Point at layers, anchors or glyphs with [text](#<ref>)"),
        base_version: z.number().int().min(0).optional().describe("The notes version you read from get_doc. Required once the artboard has notes"),
      },
    },
    wrap("write_notes", async ({ link, artboard, markdown, base_version }: { link: string; artboard?: string; markdown: string; base_version?: number }, ev) => {
      const p = parse(link);
      const stub = stubFor(p.docId);
      const state = await stub.getState();
      const doc = state.doc as VectorDoc;
      let ab = artboard;
      if (!ab && p.refs.length) {
        const id = parseRef(p.refs[0])?.id;
        ab = doc.artboards.find((a) => a.id === id)?.id ?? (id ? findLayer(doc, id)?.artboard.id : undefined);
      }
      if (!ab && doc.artboards.length === 1) ab = doc.artboards[0].id;
      if (!ab) throw new ToolError(`Pass artboard: notes belong to one artboard${doc.artboards.length ? ` (artboards: ${doc.artboards.map((a) => a.id).join(", ")})` : ", and this doc has none yet"}.`);
      ev.size = markdown.length;
      if (base_version === undefined) {
        const cur = (await stub.getNotes(ab)) as ArtboardNotes;
        if (cur.version) {
          throw new ToolError(
            `Artboard "${ab}" already has notes (v${cur.version}, last edited by ${cur.updatedBy}). Read them with get_doc, keep what's there, and call again with base_version: ${cur.version}.`,
          );
        }
      }
      ev.detail = base_version ? "edit" : "new";
      const notes = (await stub.writeNotes({ artboard: ab, body: markdown, baseVersion: base_version, by: { name: agent.name, kind: "agent" } })) as ArtboardNotes;
      const warnings = await staleRefs(stub, doc, noteRefs(notes.body));
      ev.warnings = warnings.length;
      return text({ doc_link: L.doc(p.docId), artboard: ab, notes_version: notes.version, ...(warnings.length ? { warnings } : {}) });
    }),
  );

  return server;
}

/** Stateless Streamable HTTP: a fresh server + transport per request. State lives in the Durable Objects. */
export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  ctx.waitUntil(
    request
      .clone()
      .json()
      .then((body: any) => {
        const init = (Array.isArray(body) ? body : [body]).find((m) => m?.method === "initialize");
        if (!init) return;
        const info = init.params?.clientInfo ?? {};
        return track(env, { event: "connect", name: String(info.name ?? "unknown").slice(0, 64), actor: clientFromUserAgent(request.headers.get("User-Agent")), detail: String(info.version ?? "").slice(0, 32), country: countryOf(request) });
      })
      .catch(() => {}),
  );
  const server = buildServer(env, request, ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

