// Fonts for the Worker: Google Fonts families (OFL) from Fontsource's CDN, latin subset. Static
// weights are TTFs; variable fonts are Fontsource's WOFF2 files (fontkit decodes them).
// Parsed fonts stay in the isolate; the bytes stay in the Cache API across isolates.

import { create } from "fontkit";
import { type FkFont, type FontSet, type LoadedFont, type ResolvedFont, fontKey } from "./text.ts";

const API = "https://api.fontsource.org/v1";
const CDN = "https://cdn.jsdelivr.net/fontsource/fonts";
/** Parsed font files by URL. */
const parsed = new Map<string, FkFont>();
const MAX_FONTS = 48;

export interface AxisRange { min: number; max: number; default: number }

export interface FamilyInfo {
  id: string;
  family: string;
  category: string;
  weights: number[];
  styles: string[];
  variable: boolean;
  subsets: string[];
  /** Variable axes and their ranges (variable families only; `ital` is a separate file, not an axis). */
  axes?: Record<string, AxisRange>;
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

/** Fontsource API JSON, memoized in the isolate for an hour (misses aren't kept). */
const meta = new Map<string, { at: number; v: unknown }>();
async function apiJson<T>(path: string): Promise<T | null> {
  const hit = meta.get(path);
  if (hit && Date.now() - hit.at < 3600_000) return hit.v as T;
  const res = await cachedFetch(`${API}${path}`, 86400);
  if (!res.ok) return null;
  const v = (await res.json()) as T;
  meta.set(path, { at: Date.now(), v });
  while (meta.size > 256) meta.delete(meta.keys().next().value!);
  return v;
}

/** A variable family's axes, from Fontsource's variable API. */
export async function variableAxes(id: string): Promise<Record<string, AxisRange> | null> {
  const j = await apiJson<{ axes?: Record<string, { min: string; max: string; default: string }> }>(`/variable/${encodeURIComponent(id)}`);
  if (!j) return null;
  const out: Record<string, AxisRange> = {};
  for (const [tag, a] of Object.entries(j.axes ?? {})) {
    if (tag === "ital") continue;
    out[tag] = { min: Number(a.min), max: Number(a.max), default: Number(a.default) };
  }
  return out;
}

export async function familyInfo(family: string): Promise<FamilyInfo | null> {
  const j = await apiJson<FamilyInfo>(`/fonts/${encodeURIComponent(slug(family))}`);
  if (!j) return null;
  return { id: j.id, family: j.family, category: j.category, weights: j.weights, styles: j.styles, variable: j.variable, subsets: j.subsets };
}

/** Families whose name contains `query` (case-insensitive), or every family in a category; variable ones with their axes. */
export async function searchFamilies(query: string, category?: string, limit = 20): Promise<FamilyInfo[]> {
  const all = await apiJson<FamilyInfo[]>("/fonts?type=google");
  if (!all) throw new Error("font list unavailable");
  const q = query.trim().toLowerCase();
  const found = all
    .filter((f) => (!q || f.family.toLowerCase().includes(q)) && (!category || f.category === category))
    .sort((a, b) => (a.family.toLowerCase() === q ? -1 : b.family.toLowerCase() === q ? 1 : a.family.length - b.family.length))
    .slice(0, limit)
    .map(({ id, family, category, weights, styles, variable, subsets }): FamilyInfo => ({ id, family, category, weights, styles, variable, subsets }));
  await Promise.all(found.filter((f) => f.variable).map(async (f) => {
    const axes = await variableAxes(f.id).catch(() => null);
    if (axes && Object.keys(axes).length) f.axes = axes;
  }));
  return found;
}

async function loadFile(url: string, what: string): Promise<FkFont | string> {
  const hit = parsed.get(url);
  if (hit) return hit;
  const res = await cachedFetch(url, 30 * 86400);
  if (!res.ok) return `couldn't load ${what} (${res.status})`;
  try {
    const font = create(new Uint8Array(await res.arrayBuffer())) as FkFont;
    parsed.set(url, font);
    while (parsed.size > MAX_FONTS) parsed.delete(parsed.keys().next().value!);
    return font;
  } catch (e) {
    return `couldn't read ${what}: ${e instanceof Error ? e.message : e}`;
  }
}

const subsetOf = (info: FamilyInfo) => (info.subsets.includes("latin") ? "latin" : info.subsets[0]);

/**
 * Fontsource's variable files: "full" has every axis (only when there are custom, uppercase ones),
 * "standard" the registered ones (wght, wdth, opsz, slnt), "wght" only weight.
 */
async function loadVariable(info: FamilyInfo, style: string): Promise<FkFont | string> {
  const axes = await variableAxes(info.id);
  const tags = Object.keys(axes ?? {});
  const order = tags.some((t) => t !== t.toLowerCase()) ? ["full", "standard", "wght"] : tags.some((t) => t !== "wght") ? ["standard", "wght"] : ["wght"];
  let last = `${info.family} has no variable font`;
  for (const k of order) {
    const f = await loadFile(`${CDN}/${info.id}:vf@latest/${subsetOf(info)}-${k}-${style}.woff2`, `${info.family} variable ${style}`);
    if (typeof f !== "string") {
      if (Object.keys(f.variationAxes ?? {}).length) return f;
      last = `${info.family}'s variable file has no axes`;
    } else last = f;
  }
  return last;
}

const nearest = (ws: number[], w: number) => ws.reduce((a, b) => (Math.abs(b - w) < Math.abs(a - w) ? b : a), ws[0]);

async function loadOne(f: ResolvedFont): Promise<LoadedFont | string> {
  const info = await familyInfo(f.family);
  if (!info) return `no Google Fonts family "${f.family}" (search with find_fonts)`;
  if (!info.styles.includes(f.style)) return `${info.family} has no ${f.style} style`;
  let note: string | undefined, retry = false;
  let weight = f.weight;
  if (f.axes) {
    if (info.variable) {
      const vf = await loadVariable(info, f.style);
      if (typeof vf !== "string") return { font: vf, variable: true };
      note = `${vf}; drew a static weight instead (axes ignored)`;
      retry = true;
    } else note = `${info.family} isn't a variable font; drew a static weight instead (axes ignored)`;
    weight = nearest(info.weights, Math.round(f.axes.wght ?? f.weight));
    note = note.replace("a static weight", `the static ${weight} weight`);
  } else if (!info.weights.includes(weight)) return `${info.family} has no weight ${weight} (weights: ${info.weights.join(", ")})`;
  const url = `${CDN}/${info.id}@latest/${subsetOf(info)}-${weight}-${f.style}.ttf`;
  const font = await loadFile(url, `${info.family} ${weight} ${f.style}`);
  if (typeof font === "string") return font;
  return { font, variable: false, ...(note ? { note } : {}), ...(retry ? { retry } : {}) };
}

/** Load (or reuse) every font in `specs`. Never throws: a font that can't load maps to the reason. */
export async function loadFonts(specs: ResolvedFont[]): Promise<FontSet> {
  const out: FontSet = new Map();
  await Promise.all(
    specs.map(async (f) => {
      const v = await loadOne(f).catch((e) => `couldn't load ${f.family}: ${e instanceof Error ? e.message : e}`);
      out.set(fontKey(f), v);
    }),
  );
  return out;
}
