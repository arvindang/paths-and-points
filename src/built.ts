// Rendering in the Worker isolate: fonts, SVG and facts cached per <doc>:<version>, PNGs through resvg.
// The Durable Object never renders.

import { Resvg, initWasm } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import type { VectorDoc } from "./schema.ts";
import { type Rendered, render } from "./render.ts";
import { loadFonts } from "./fonts.ts";
import { fontsNeeded } from "./text.ts";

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
  const out = render(doc, fonts);
  // a font that failed to load (network) shouldn't pin a broken render to this version
  if (![...fonts.values()].some((f) => typeof f === "string" || f.retry)) {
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
