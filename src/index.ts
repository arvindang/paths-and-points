import { type CommentAuthor, VectorDocFile } from "./doc-file.ts";
import { handleMcp } from "./mcp.ts";
import { newDocId } from "./ids.ts";
import { countryOf, track } from "./analytics.ts";
import { bindMedia, embedAssets, getImage, linkAssets, pdfFor, rasterize, renderFor, storeImage } from "./built.ts";
import type { VectorDoc } from "./schema.ts";

export { VectorDocFile };

export interface Env {
  DOCS: DurableObjectNamespace<VectorDocFile>;
  ASSETS: Fetcher;
  EVENTS?: AnalyticsEngineDataset;
  /** Uploaded images, keyed <doc>/<asset id>. */
  MEDIA?: R2Bucket;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

/** Errors are {error}; the status comes from the message, so keep wording in step with this (and mcp.ts errorKind). */
const errorStatus = (message: string) =>
  /version conflict|being edited by another session/i.test(message) ? 409
  : /written in another browser/i.test(message) ? 403
  : /too large/i.test(message) ? 413
  : /aren't configured/i.test(message) ? 501
  : /not found/i.test(message) ? 404
  : 400;

/** Doc links are the only access control, so keep them out of search indexes and Referer headers. */
const PRIVATE_HEADERS = { "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

/** The viewer inlines SVG the Worker generated from validated data; nothing user-authored runs or loads. */
const VIEWER_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    bindMedia(env.MEDIA);
    const res = await route(request, env, ctx);
    const path = new URL(request.url).pathname;
    if (res.status === 101 || !(path.startsWith("/d/") || path.startsWith("/api/"))) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(PRIVATE_HEADERS)) out.headers.set(k, v);
    return out;
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  // 308 keeps the method and body, so MCP POSTs to www survive the redirect
  if (url.hostname === "www.pathsandpoints.com") {
    url.hostname = "pathsandpoints.com";
    return Response.redirect(url.toString(), 308);
  }

  if (path === "/mcp" || path.startsWith("/mcp/")) return handleMcp(request, env, ctx);

  // Viewer page for /d/<doc>; the #refs are read client-side
  if (/^\/d\/[a-z0-9]+\/?$/.test(path)) {
    const page = await env.ASSETS.fetch(new Request(new URL("/doc", url), request));
    const out = new Response(page.body, page);
    out.headers.set("Content-Security-Policy", VIEWER_CSP);
    out.headers.set("Cache-Control", "no-cache");
    return out;
  }

  const stub = (docId: string) => env.DOCS.get(env.DOCS.idFromName(docId));

  try {
    if (path === "/api/docs" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { name?: string };
      const id = newDocId();
      const state = await stub(id).init(id, String(body.name || "Untitled").slice(0, 120), undefined, "person");
      ctx.waitUntil(track(env, { event: "create", name: "web", docId: id, country: countryOf(request) }));
      return json({ ...state, link: `${url.origin}/d/${id}` }, 201);
    }

    // state + the render: per-artboard SVG and every ref's measured facts
    let m = path.match(/^\/api\/docs\/([a-z0-9]+)$/);
    if (m) {
      const s = stub(m[1]);
      if (request.method === "PATCH") {
        const body = (await request.json().catch(() => ({}))) as { name?: string };
        if (body.name) await s.rename(String(body.name).slice(0, 120));
      }
      if (!(await s.exists())) return json({ error: "not_found" }, 404);
      const state = await s.getState();
      // ?v=<n>: that version, read-only (history). latest is always the current version.
      const v = url.searchParams.get("v");
      if (v && /^\d+$/.test(v) && Number(v) !== state.version) {
        const t = (await s.getDoc(Number(v))) as unknown as { version: number; doc: VectorDoc; summary: string; by: string; at: number };
        const r = await renderFor(m[1], t.version, t.doc);
        return json({ ...state, version: t.version, doc: t.doc, latest: state.version, render: r });
      }
      const r = await renderFor(m[1], state.version, state.doc as VectorDoc);
      return json({ ...state, latest: state.version, render: { ...r, artboards: r.artboards.map((a) => ({ ...a, svg: linkAssets(a.svg, m![1]) })) } });
    }

    // history: versions newest first, and what changed between two of them
    m = path.match(/^\/api\/docs\/([a-z0-9]+)\/(history|diff)$/);
    if (m && request.method === "GET") {
      const s = stub(m[1]);
      if (!(await s.exists())) return json({ error: "not_found" }, 404);
      if (m[2] === "history") return json({ versions: await s.listVersions(Number(url.searchParams.get("limit")) || 200) });
      const from = Number(url.searchParams.get("from")), to = url.searchParams.get("to");
      if (!Number.isInteger(from) || from < 0) return json({ error: "Pass from=<version>." }, 400);
      return json(await s.diffVersions(from, to && /^\d+$/.test(to) ? Number(to) : undefined));
    }

    // comments: people in the viewer. The agent's side is get_doc, resolve and the comment MCP tool.
    m = path.match(/^\/api\/docs\/([a-z0-9]+)\/comments(?:\/([a-z0-9]+))?(?:\/([a-z0-9]+))?$/);
    if (m) {
      const [, docId, threadId, commentId] = m;
      const s = stub(docId);
      if (!(await s.exists())) return json({ error: "not_found" }, 404);
      if (request.method === "GET" && !commentId) return json(threadId ? await s.getThread(threadId) : { threads: await s.listThreads() });
      const body = (await request.json().catch(() => ({}))) as {
        ref?: string; rel?: unknown; version?: number; body?: string; status?: string; secret?: string;
        author?: { id?: string; name?: string; secret?: string };
      };
      const author: CommentAuthor = { id: String(body.author?.id ?? ""), name: String(body.author?.name ?? ""), secret: body.author?.secret, kind: "person" };
      if (request.method === "POST" && !threadId) {
        const version = Number.isInteger(body.version) ? body.version : undefined;
        return json(await s.createThread({ ref: String(body.ref ?? ""), rel: body.rel, version, body: String(body.body ?? ""), author }), 201);
      }
      if (request.method === "POST" && threadId && !commentId) return json(await s.reply(threadId, String(body.body ?? ""), author));
      if (request.method === "PATCH" && threadId && !commentId) {
        return json(await s.setThreadStatus(threadId, body.status === "resolved" ? "resolved" : "open", String(body.author?.name ?? "")));
      }
      if (request.method === "DELETE" && threadId && commentId) return json({ thread: await s.deleteComment(threadId, commentId, body.secret) });
      return json({ error: "Method not allowed" }, 405);
    }

    // notes, one per artboard: people in the viewer. The agent's side is get_doc and write_notes.
    m = path.match(/^\/api\/docs\/([a-z0-9]+)\/notes(?:\/([a-z][a-z0-9-]*))?$/);
    if (m) {
      const s = stub(m[1]);
      if (!(await s.exists())) return json({ error: "not_found" }, 404);
      if (request.method === "GET") return json(m[2] ? await s.getNotes(m[2]) : { notes: await s.listNotes() });
      if (request.method !== "PUT" || !m[2]) return json({ error: "Method not allowed" }, 405);
      const body = (await request.json().catch(() => ({}))) as { body?: string; baseVersion?: number; by?: string };
      const baseVersion = Number.isInteger(body.baseVersion) ? body.baseVersion : undefined;
      return json(await s.writeNotes({ artboard: m[2], body: String(body.body ?? ""), baseVersion, by: { name: String(body.by ?? ""), kind: "person" } }));
    }

    m = path.match(/^\/api\/docs\/([a-z0-9]+)\/ws$/);
    if (m) {
      const s = stub(m[1]);
      if (!(await s.exists())) return json({ error: "not_found" }, 404);
      return s.fetch(request);
    }

    // images: upload (raw bytes; PNG or JPEG) and serve, by content id
    m = path.match(/^\/api\/docs\/([a-z0-9]+)\/assets(?:\/([0-9a-f]{24}))?$/);
    if (m) {
      const [, docId, src] = m;
      if (!src && request.method === "POST") {
        if (!(await stub(docId).exists())) return json({ error: "not_found" }, 404);
        const len = Number(request.headers.get("Content-Length") ?? 0);
        if (len > 8 * 1048576) return json({ error: "Image too large (limit 8 MB)" }, 413);
        const up = await storeImage(docId, new Uint8Array(await request.arrayBuffer()));
        ctx.waitUntil(track(env, { event: "upload", name: "web", docId, country: countryOf(request), size: up.bytes }));
        return json({ ...up, layer: { type: "image", at: [0, 0], size: [up.width, up.height], src: up.src } }, up.existed ? 200 : 201);
      }
      if (src && request.method === "GET") {
        const obj = await getImage(docId, src);
        if (!obj) return json({ error: "Image not found" }, 404);
        return new Response(obj.body, {
          headers: { "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream", "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" },
        });
      }
      return json({ error: "Use POST /api/docs/<doc>/assets with the image bytes, or GET /api/docs/<doc>/assets/<src>" }, 405);
    }

    // export: every artboard as one PDF, a page each
    m = path.match(/^\/api\/docs\/([a-z0-9]+)\/artboards\.pdf$/);
    if (m) {
      const docId = m[1];
      const s = stub(docId);
      if (!(await s.exists())) return json({ error: "not_found" }, 404);
      const v = url.searchParams.get("v");
      const t = (await s.getDoc(v && /^\d+$/.test(v) ? Number(v) : undefined)) as unknown as { version: number; doc: VectorDoc };
      if (!t.doc.artboards.length) return json({ error: "This doc has no artboards yet" }, 404);
      const { pdf } = await pdfFor(docId, t.doc, undefined, (await s.getState()).name);
      return new Response(pdf, { headers: { "Content-Type": "application/pdf", "Content-Disposition": `${url.searchParams.has("download") ? "attachment" : "inline"}; filename="artboards-v${t.version}.pdf"`, "Cache-Control": "private, max-age=60" } });
    }

    // export: an artboard as SVG, PNG or PDF
    m = path.match(/^\/api\/docs\/([a-z0-9]+)\/artboards\/([a-z][a-z0-9-]*)\.(svg|png|pdf)$/);
    if (m) {
      const [, docId, abId, ext] = m;
      const s = stub(docId);
      if (!(await s.exists())) return json({ error: "not_found" }, 404);
      const v = url.searchParams.get("v");
      const t = (await s.getDoc(v && /^\d+$/.test(v) ? Number(v) : undefined)) as unknown as { version: number; doc: VectorDoc };
      const r = await renderFor(docId, t.version, t.doc);
      const ab = r.artboards.find((a) => a.id === abId);
      if (!ab) return json({ error: `Artboard "${abId}" not found` }, 404);
      const name = `${abId}-v${t.version}.${ext}`;
      const headers = { "Content-Disposition": `${url.searchParams.has("download") ? "attachment" : "inline"}; filename="${name}"`, "Cache-Control": "private, max-age=60" };
      if (ext === "pdf") {
        const { pdf } = await pdfFor(docId, t.doc, [abId], abId);
        return new Response(pdf, { headers: { ...headers, "Content-Type": "application/pdf" } });
      }
      const svgOut = await embedAssets(ab.svg, docId);
      if (ext === "svg") return new Response(svgOut, { headers: { ...headers, "Content-Type": "image/svg+xml", "Content-Security-Policy": "script-src 'none'" } });
      const scale = Math.min(4, Math.max(0.1, Number(url.searchParams.get("scale") ?? 2) || 2));
      const longest = Math.min(8192, Math.max(ab.size[0], ab.size[1]) * scale);
      const png = await rasterize(svgOut, ab.size, longest);
      return new Response(png, { headers: { ...headers, "Content-Type": "image/png" } });
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return json({ error: message }, errorStatus(message));
  }

  return env.ASSETS.fetch(request);
}
