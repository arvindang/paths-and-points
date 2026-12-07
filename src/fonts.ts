// Fonts for the Worker: Google Fonts families (OFL) from Fontsource's CDN, static TTFs, latin subset.
// Parsed fonts stay in the isolate; the TTF bytes stay in the Cache API across isolates.

import * as opentype from "opentype.js";

/** The ESM build (bundlers) exports parse; Node loads the CommonJS build, where it sits on default. */
const parse = (opentype.parse ?? (opentype as unknown as { default: typeof opentype }).default.parse) as (b: ArrayBuffer) => unknown;
import { type FontSet, type OtFont, type ResolvedFont, fontKey } from "./text.ts";

const API = "https://api.fontsource.org/v1/fonts";
const parsed = new Map<string, OtFont | string>();
const MAX_FONTS = 48;

export interface FamilyInfo {
  id: string;
  family: string;
  category: string;
  weights: number[];
  styles: string[];
  variable: boolean;
  subsets: string[];
}

const slug = (family: string) => family.trim().toLowerCase().replace(/\s+/g, "-");

async function cachedFetch(url: string, ttl: number): Promise<Response> {
  const cache = typeof caches !== "undefined" ? (caches as unknown as { default: Cache }).default : undefined;
  const hit = await cache?.match(url);
  if (hit) return hit;
  const res = await fetch(url, { headers: { "User-Agent": "paths-and-points" } });
  if (res.ok && cache) {
    const copy = new Response(res.clone().body, res);
    copy.headers.set("Cache-Control", `public, max-age=${ttl}`);
    await cache.put(url, copy).catch(() => {});
  }
  return res;
}

export async function familyInfo(family: string): Promise<FamilyInfo | null> {
  const res = await cachedFetch(`${API}/${encodeURIComponent(slug(family))}`, 86400);
  if (!res.ok) return null;
  const j = (await res.json()) as FamilyInfo & { variants?: unknown };
  return { id: j.id, family: j.family, category: j.category, weights: j.weights, styles: j.styles, variable: j.variable, subsets: j.subsets };
}

/** Families whose name contains `query` (case-insensitive), or every family in a category. */
export async function searchFamilies(query: string, category?: string, limit = 20): Promise<FamilyInfo[]> {
  const res = await cachedFetch(`${API}?type=google`, 86400);
  if (!res.ok) throw new Error(`font list unavailable (${res.status})`);
  const all = (await res.json()) as FamilyInfo[];
  const q = query.trim().toLowerCase();
  return all
    .filter((f) => (!q || f.family.toLowerCase().includes(q)) && (!category || f.category === category))
    .sort((a, b) => (a.family.toLowerCase() === q ? -1 : b.family.toLowerCase() === q ? 1 : a.family.length - b.family.length))
    .slice(0, limit)
    .map(({ id, family, category, weights, styles, variable, subsets }) => ({ id, family, category, weights, styles, variable, subsets }));
}

async function loadOne(f: ResolvedFont): Promise<OtFont | string> {
  const info = await familyInfo(f.family);
  if (!info) return `no Google Fonts family "${f.family}" (search with find_fonts)`;
  if (!info.weights.includes(f.weight)) return `${info.family} has no weight ${f.weight} (weights: ${info.weights.join(", ")})`;
  if (!info.styles.includes(f.style)) return `${info.family} has no ${f.style} style`;
  const subset = info.subsets.includes("latin") ? "latin" : info.subsets[0];
  const url = `https://cdn.jsdelivr.net/fontsource/fonts/${info.id}@latest/${subset}-${f.weight}-${f.style}.ttf`;
  const res = await cachedFetch(url, 30 * 86400);
  if (!res.ok) return `couldn't load ${info.family} ${f.weight} ${f.style} (${res.status})`;
  try {
    return parse(await res.arrayBuffer()) as unknown as OtFont;
  } catch (e) {
    return `couldn't read ${info.family}: ${e instanceof Error ? e.message : e}`;
  }
}

/** Load (or reuse) every font in `specs`. Never throws: a font that can't load maps to the reason. */
export async function loadFonts(specs: ResolvedFont[]): Promise<FontSet> {
  const out: FontSet = new Map();
  await Promise.all(
    specs.map(async (f) => {
      const k = fontKey(f);
      let v = parsed.get(k);
      if (v === undefined) {
        v = await loadOne(f).catch((e) => `couldn't load ${f.family}: ${e instanceof Error ? e.message : e}`);
        // keep failures out of the cache so a network blip doesn't stick
        if (typeof v !== "string") {
          parsed.set(k, v);
          while (parsed.size > MAX_FONTS) parsed.delete(parsed.keys().next().value!);
        }
      }
      out.set(k, v);
    }),
  );
  return out;
}
