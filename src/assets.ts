// Uploaded images (PNG, JPEG): what a file is (by its bytes, not its name or headers), its natural size, and
// its content id. Environment-neutral (Web Crypto only). Storage is the Worker's job (src/built.ts).

import type { AssetInfo } from "./base.ts";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Decoding for PDF and PNG export costs width × height × 4 bytes, so keep images print-sized, not huge. */
export const MAX_IMAGE_PIXELS = 25_000_000;

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** PNG or JPEG with its natural size; an Error saying why not otherwise (WebP and SVG are refused). */
export function sniffImage(b: Uint8Array): AssetInfo & { components?: number } {
  if (b.length < 24) throw new Error("Not an image: the file is too short.");
  if (b[0] === 0x89 && ascii(b, 1, 3) === "PNG") {
    if (ascii(b, 12, 4) !== "IHDR") throw new Error("Unreadable PNG: no IHDR chunk.");
    return check({ type: "image/png", w: u32be(b, 16), h: u32be(b, 20) });
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
      const len = u16be(b, i + 2);
      // SOF0–SOF15 except DHT (C4), JPG (C8), DAC (CC)
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { ...check({ type: "image/jpeg", h: u16be(b, i + 5), w: u16be(b, i + 7) }), components: b[i + 9] };
      }
      i += 2 + len;
    }
    throw new Error("Unreadable JPEG: no frame header.");
  }
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    // resvg-wasm 2.6 (PNG export, render, PDF) can't decode WebP: it would draw blank there
    throw new Error("WebP isn't supported yet (PNG and PDF export can't decode it). Convert it to PNG or JPEG and upload that.");
  }
  const head = new TextDecoder().decode(b.subarray(0, 512)).trimStart().toLowerCase();
  if (head.startsWith("<svg") || head.startsWith("<?xml") || head.includes("<svg")) {
    throw new Error("SVG isn't accepted as an image (it could carry scripts or outside references). Draw it as path layers instead: its path d strings work as-is in path layers.");
  }
  throw new Error("Not a PNG or JPEG image.");
}

function check(a: AssetInfo): AssetInfo {
  if (!a.w || !a.h) throw new Error("Unreadable image: zero width or height.");
  if (a.w * a.h > MAX_IMAGE_PIXELS) throw new Error(`Image too large: ${a.w}×${a.h} px (limit ${MAX_IMAGE_PIXELS / 1e6} megapixels). Scale it down first.`);
  return a;
}

/** The asset id: the first 24 hex chars of the bytes' SHA-256. Same bytes, same id. */
export async function assetId(b: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return [...h.subarray(0, 12)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Every image src a doc uses, in artboards and symbols. */
export function assetsNeeded(doc: { artboards?: { layers?: unknown[] }[]; symbols?: Record<string, { layers?: unknown[] }> }): string[] {
  const out = new Set<string>();
  const lists = [...(doc.artboards ?? []).map((a) => a.layers), ...Object.values(doc.symbols ?? {}).map((s) => s?.layers)];
  for (const layers of lists) for (const l of (layers ?? []) as { type?: string; src?: unknown }[]) if (l?.type === "image" && typeof l.src === "string") out.add(l.src);
  return [...out];
}
