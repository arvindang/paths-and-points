// Rendering in the Worker isolate: fonts, SVG and facts cached per <doc>:<version>, PNGs through resvg.
// The Durable Object never renders.

import { Resvg, initWasm } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import type { AssetInfo, AssetSet, VectorDoc } from "./schema.ts";
import { type Rendered, buildArtboard, render } from "./render.ts";
import { loadFonts } from "./fonts.ts";
import { fontsNeeded } from "./text.ts";
import { MAX_IMAGE_BYTES, assetId, assetsNeeded, sniffImage } from "./assets.ts";
import { type PdfImage, deflate, writePdf } from "./pdf.ts";

// ---------- uploaded images (R2, keyed <doc>/<asset id>) ----------

let media: R2Bucket | null = null;
/** The Worker's R2 binding for uploaded images; set once per request by the router. */
export const bindMedia = (bucket: R2Bucket | undefined) => { media = bucket ?? null; };

/** Natural size and type of assets, by <doc>/<id>. Assets are content-addressed, so entries never go stale. */
const infos = new Map<string, AssetInfo>();

async function assetInfos(docId: string, doc: VectorDoc): Promise<{ assets: AssetSet; complete: boolean }> {
  const assets: AssetSet = new Map();
  let complete = true;
  await Promise.all(assetsNeeded(doc).map(async (src) => {
    const key = `${docId}/${src}`;
    let info = infos.get(key);
    if (!info && media) {
      const head = await media.head(key).catch(() => null);
      const m = head?.customMetadata;
      if (m?.w && m?.h) infos.set(key, (info = { w: Number(m.w), h: Number(m.h), type: head!.httpMetadata?.contentType ?? "image/png" }));
    }
    if (info) assets.set(src, info);
    else complete = false;
  }));
  return { assets, complete };
}

export interface Uploaded { src: string; width: number; height: number; type: string; bytes: number; existed: boolean }

/** Stores an image for a doc. Checks the bytes themselves (PNG or JPEG; WebP and SVG refused) and the size limits. */
export async function storeImage(docId: string, bytes: Uint8Array): Promise<Uploaded> {
  if (!media) throw new Error("Image uploads aren't configured on this server (no R2 binding).");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`Image too large: ${(bytes.length / 1048576).toFixed(1)} MB (limit ${MAX_IMAGE_BYTES / 1048576} MB).`);
  const info = sniffImage(bytes);
  const src = await assetId(bytes);
  const key = `${docId}/${src}`;
  const existed = !!(await media.head(key));
  if (!existed) await media.put(key, bytes, { httpMetadata: { contentType: info.type }, customMetadata: { w: String(info.w), h: String(info.h) } });
  infos.set(key, { w: info.w, h: info.h, type: info.type });
  return { src, width: info.w, height: info.h, type: info.type, bytes: bytes.length, existed };
}

export async function getImage(docId: string, src: string): Promise<R2ObjectBody | null> {
  return media ? media.get(`${docId}/${src}`) : null;
}

/** Image bytes for embedding, kept for a few requests (exports render the same images repeatedly). */
const bytesCache = new Map<string, Uint8Array>();
async function imageBytes(docId: string, src: string): Promise<Uint8Array | null> {
  const key = `${docId}/${src}`;
  const hit = bytesCache.get(key);
  if (hit) return hit;
  const obj = await getImage(docId, src);
  if (!obj) return null;
  const b = new Uint8Array(await obj.arrayBuffer());
  bytesCache.set(key, b);
  let total = 0;
  for (const [k, v] of [...bytesCache].reverse()) if ((total += v.length) > 24 * 1048576) bytesCache.delete(k);
  return b;
}

const ASSET_HREF = /href="asset:([0-9a-f]{24})"/g;

/** For the viewer: images load from the doc's asset URL (same origin, cacheable). */
export const linkAssets = (svg: string, docId: string) => svg.replace(ASSET_HREF, (_, src) => `href="/api/docs/${docId}/assets/${src}"`);

/** For exports and rasterizing: images inlined as data URIs, so the file stands alone. */
export async function embedAssets(svg: string, docId: string): Promise<string> {
  const srcs = [...new Set([...svg.matchAll(ASSET_HREF)].map((m) => m[1]))];
  if (!srcs.length) return svg;
  const uris = new Map<string, string>();
  for (const src of srcs) {
    const b = await imageBytes(docId, src);
    const type = infos.get(`${docId}/${src}`)?.type ?? "image/png";
    if (b) uris.set(src, `data:${type};base64,${toBase64(b)}`);
  }
  return svg.replace(ASSET_HREF, (m, src) => (uris.has(src) ? `href="${uris.get(src)}"` : m));
}

/** Versions are immutable, so a render is cached by <doc>:<version> with no invalidation. */
const renders = new Map<string, Rendered>();
const CACHE = 16;

export async function renderFor(docId: string, version: number, doc: VectorDoc): Promise<Rendered> {
  const key = `${docId}:${version}`;
  const hit = renders.get(key);
  if (hit) {
    renders.delete(key);
    renders.set(key, hit);
    return hit;
  }
  const fonts = await loadFonts(fontsNeeded(doc));
  const { assets, complete } = await assetInfos(docId, doc);
  const out = render(doc, fonts, assets);
  // a font that failed to load (network) or an image not uploaded yet shouldn't pin a broken render to this version
  if (complete && ![...fonts.values()].some((f) => typeof f === "string" || f.retry)) {
    renders.set(key, out);
    while (renders.size > CACHE) renders.delete(renders.keys().next().value!);
  }
  return out;
}

let ready: Promise<void> | null = null;
const resvg = () => (ready ??= initWasm(resvgWasm).catch((e) => {
  ready = null;
  throw e;
}));

/** An artboard as PNG, its longest side scaled to `longest` px. Text is already outlines, so resvg needs no fonts. */
export async function rasterize(svg: string, size: [number, number], longest: number): Promise<Uint8Array> {
  await resvg();
  const fit = size[0] >= size[1] ? ({ mode: "width", value: Math.round(longest) } as const) : ({ mode: "height", value: Math.round(longest) } as const);
  const r = new Resvg(svg, { fitTo: fit, background: "rgba(255,255,255,0)", font: { loadSystemFonts: false } });
  const img = r.render();
  const png = img.asPng();
  img.free();
  r.free();
  return png;
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------- PDF ----------

/** Decoded RGBA pixels of a PNG, through resvg (premultiplied, as resvg renders them). */
async function decodePixels(bytes: Uint8Array, type: string, w: number, h: number): Promise<Uint8Array> {
  await resvg();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><image width="${w}" height="${h}" preserveAspectRatio="none" href="data:${type};base64,${toBase64(bytes)}"/></svg>`;
  const r = new Resvg(svg, { fitTo: { mode: "original" }, font: { loadSystemFonts: false } });
  const img = r.render();
  const px = img.pixels;
  img.free();
  r.free();
  return px;
}

async function pdfImage(docId: string, src: string): Promise<PdfImage | null> {
  const bytes = await imageBytes(docId, src);
  if (!bytes) return null;
  const info = sniffImage(bytes);
  if (info.type === "image/jpeg" && info.components && [1, 3, 4].includes(info.components)) return { kind: "jpeg", w: info.w, h: info.h, components: info.components, data: bytes };
  const px = await decodePixels(bytes, info.type, info.w, info.h);
  const n = info.w * info.h;
  const rgb = new Uint8Array(n * 3), alpha = new Uint8Array(n);
  let opaque = true;
  for (let i = 0; i < n; i++) {
    const a = px[i * 4 + 3];
    // PDF wants straight color under the soft mask
    const k = a && a < 255 ? 255 / a : 1;
    rgb[i * 3] = Math.min(255, Math.round(px[i * 4] * k));
    rgb[i * 3 + 1] = Math.min(255, Math.round(px[i * 4 + 1] * k));
    rgb[i * 3 + 2] = Math.min(255, Math.round(px[i * 4 + 2] * k));
    alpha[i] = a;
    if (a !== 255) opaque = false;
  }
  return { kind: "raw", w: info.w, h: info.h, rgb: await deflate(rgb), ...(opaque ? {} : { alpha: await deflate(alpha) }) };
}

/** Artboards as one vector PDF, a page each (all of them when `artboards` is omitted). */
export async function pdfFor(docId: string, doc: VectorDoc, artboards?: string[], title?: string): Promise<{ pdf: Uint8Array; warnings: string[] }> {
  const fonts = await loadFonts(fontsNeeded(doc));
  const { assets } = await assetInfos(docId, doc);
  const warnings: string[] = [];
  const abs = artboards ? doc.artboards.filter((a) => artboards.includes(a.id)) : doc.artboards;
  const pages = abs.map((ab) => ({ artboard: ab, nodes: buildArtboard(doc, fonts, assets, ab, (m) => warnings.push(m)).top }));
  const pdf = await writePdf(doc, pages, (src) => pdfImage(docId, src), title);
  return { pdf, warnings };
}

/** Fetches an image for add_image: http(s) only, size-capped while it streams. */
export async function fetchImage(url: string): Promise<Uint8Array> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Couldn't read "${url}" as a URL.`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("url must be http(s); pass other images as base64 data.");
  const res = await fetch(u.toString(), { headers: { Accept: "image/png,image/jpeg" }, redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`Fetching the image failed: HTTP ${res.status}.`);
  if (Number(res.headers.get("Content-Length") ?? 0) > MAX_IMAGE_BYTES) throw new Error(`Image too large (limit ${MAX_IMAGE_BYTES / 1048576} MB).`);
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw new Error(`Image too large (limit ${MAX_IMAGE_BYTES / 1048576} MB).`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
