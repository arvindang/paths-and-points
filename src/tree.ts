// Pure doc operations: canonical JSON, lookup, diff, scoped edits (applyOps), did-you-mean.
// Runs in the Durable Object and the Worker: no DOM, no node, no WASM.

import { type Artboard, type Issue, type Layer, type SymbolDef, type VectorDoc, ID_RE, childrenOf, instanceCount, parseRef, refTop, validate } from "./schema.ts";
import { LAYER_TYPES, KINDS, kindOf } from "./layers/index.ts";

// ---------- canonical JSON ----------

const KEY_ORDER = [...new Set([
  "units", "swatches", "fonts", "symbols", "artboards", "id", "name", "type", "hidden",
  ...LAYER_TYPES.flatMap((t) => KINDS[t].keys),
  "fill", "stroke", "color", "width", "cap", "join", "dash", "opacity", "blend", "shadow", "blur",
  "scale", "rotate", "move", "note", "background", "layers",
])];
const rank = (k: string) => { const i = KEY_ORDER.indexOf(k); return i < 0 ? KEY_ORDER.length : i; };

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortKeys(x);
    }
    return out;
  }
  return v;
}

/** Compact JSON with a stable key order (id/type first, then geometry, then style). */
export function canonical(doc: unknown): string {
  return JSON.stringify(sortKeys(doc));
}

// ---------- lookup ----------

export interface LayerLocation { layer: Layer; artboard: Artboard; artboardIndex: number; index: number }

export function findLayer(doc: VectorDoc, id: string): LayerLocation | undefined {
  const abs = doc.artboards ?? [];
  for (let ai = 0; ai < abs.length; ai++) {
    const i = (abs[ai].layers ?? []).findIndex((l) => l?.id === id);
    if (i >= 0) return { layer: abs[ai].layers[i], artboard: abs[ai], artboardIndex: ai, index: i };
  }
  return undefined;
}

/** A layer by ref id, following <use>/<id> paths into placed symbols. `symbol` is the symbol it lives in (for inner layers). */
export function layerAt(doc: VectorDoc, id: string): { layer: Layer; artboard: string; symbol?: string; use?: string } | undefined {
  const [top, ...rest] = id.split("/");
  const loc = findLayer(doc, top);
  if (!loc) return undefined;
  let layer: Layer = loc.layer, symbol: string | undefined, use: string | undefined;
  for (const seg of rest) {
    if (layer.type !== "use") return undefined;
    const sym: SymbolDef | undefined = doc.symbols?.[layer.symbol];
    const inner = sym?.layers.find((l) => l.id === seg);
    if (!inner) return undefined;
    symbol = layer.symbol;
    use = use ? `${use}/${layer.id}` : layer.id;
    layer = inner;
  }
  return { layer, artboard: loc.artboard.id, ...(symbol ? { symbol, use } : {}) };
}

/** Use layers (doc-level ids) that place `name`, directly or through other symbols. */
export function usesOf(doc: VectorDoc, names: Set<string>): string[] {
  const all = new Set(names);
  // symbols placing a changed symbol change too
  for (let grew = true; grew;) {
    grew = false;
    for (const [n, sym] of Object.entries(doc.symbols ?? {})) {
      if (!all.has(n) && (sym?.layers ?? []).some((l) => l?.type === "use" && all.has(l.symbol))) {
        all.add(n);
        grew = true;
      }
    }
  }
  return (doc.artboards ?? []).flatMap((a) => (a.layers ?? []).filter((l) => l?.type === "use" && all.has(l.symbol)).map((l) => l.id));
}

export const findArtboard = (doc: VectorDoc, id: string) => (doc.artboards ?? []).find((a) => a.id === id);

/** Artboard ids then layer ids, in document order. */
export function allIds(doc: VectorDoc): string[] {
  const abs = doc.artboards ?? [];
  return [...abs.map((a) => a.id), ...abs.flatMap((a) => (a.layers ?? []).map((l) => l?.id))];
}

/** The group or repeat that draws a layer, if any. */
export function parentOf(doc: VectorDoc, id: string): string | undefined {
  const loc = findLayer(doc, id);
  return loc?.artboard.layers.find((l) => childrenOf(l).includes(id))?.id;
}

// ---------- diff ----------

export interface TreeDiff { added: string[]; changed: string[]; removed: string[] }

/** By id. A layer "changes" when its JSON or artboard does; an artboard when its own fields do. Reordering alone isn't reported. */
export function diff(prev: VectorDoc, next: VectorDoc): TreeDiff {
  const key = (d: VectorDoc) => {
    const m = new Map<string, string>();
    for (const a of d.artboards ?? []) {
      const { layers: _l, ...head } = a;
      m.set(a.id, canonical({ artboard: head }));
      for (const l of a.layers ?? []) m.set(l.id, canonical({ in: a.id, l }));
    }
    return m;
  };
  const a = key(prev), b = key(next);
  const out: TreeDiff = { added: [], changed: [], removed: [] };
  for (const [id, v] of b) {
    if (!a.has(id)) out.added.push(id);
    else if (a.get(id) !== v) out.changed.push(id);
  }
  for (const id of a.keys()) if (!b.has(id)) out.removed.push(id);
  // swatches and fonts affect every layer that uses them: report as changed under the doc
  if (canonical(prev.swatches ?? {}) !== canonical(next.swatches ?? {})) out.changed.push("swatches");
  if (canonical(prev.fonts ?? {}) !== canonical(next.fonts ?? {})) out.changed.push("fonts");
  // a symbol's change is reported as symbols.<name>, plus every use that draws it
  const ps = prev.symbols ?? {}, ns = next.symbols ?? {};
  const touched = new Set([...Object.keys(ps), ...Object.keys(ns)].filter((n) => canonical(ps[n] ?? null) !== canonical(ns[n] ?? null)));
  if (touched.size) {
    for (const id of usesOf(next, touched)) if (!out.changed.includes(id) && !out.added.includes(id)) out.changed.push(id);
    for (const n of touched) out.changed.push(`symbols.${n}`);
  }
  return out;
}

// ---------- refs against a doc ----------

/** Why `ref` doesn't point at anything in `doc` (null when it may: anchor and glyph numbers are checked against geometry). */
export function refProblem(doc: VectorDoc, ref: string): string | null {
  const r = parseRef(ref);
  if (!r) return `"${ref}" is not a ref (expected layer, layer:n, layer.anchor:k, text.glyph:k or use/id)`;
  if (findArtboard(doc, r.id)) return r.instance || r.part ? `"${r.id}" is an artboard; it has no instances, anchors or glyphs` : null;
  const loc = layerAt(doc, r.id);
  if (!loc) {
    if (r.id.includes("/")) {
      const top = findLayer(doc, refTop(r.id))?.layer;
      if (!top) return `no artboard or layer "${refTop(r.id)}"`;
      return `"${r.id}" isn't a layer inside a placed symbol: ${top.type === "use" ? `the path names a layer its symbol doesn't have` : `"${top.id}" is a ${top.type}, not a use`}`;
    }
    return `no artboard or layer "${r.id}"`;
  }
  const l = loc.layer;
  const kind = kindOf(l);
  if (r.instance) {
    if (!kind.instances) return `"${r.id}" is a ${l.type}, not a repeat; only repeats have instances`;
    const n = instanceCount(l);
    if (r.instance > n) return `"${r.id}" has ${n} instance${n === 1 ? "" : "s"}`;
    if (r.part) return `instances have no anchors or glyphs of their own; point at "${childrenOf(l)[0]}" instead`;
  }
  if (r.part && !kind.parts.includes(r.part)) {
    const has = LAYER_TYPES.filter((t) => KINDS[t].parts.includes(r.part!));
    return `"${r.id}" is a ${l.type}; ${r.part}s belong to ${has.join(", ")}`;
  }
  return null;
}

// ---------- applyOps ----------

type Where = { artboard?: string; after?: string; before?: string };
export type EditOp =
  | { op: "update"; id: string; set: Record<string, unknown> }
  | { op: "replace"; id: string; layer: Layer }
  | ({ op: "add"; layer: Layer } & Where)
  | ({ op: "move"; id: string; to?: "front" | "back" } & Where)
  | { op: "add_artboard"; artboard: Artboard }
  | { op: "remove"; id: string }
  | { op: "rename"; id: string; to: string }
  | { op: "symbol"; name: string; symbol?: SymbolDef | null; to?: string };

export type ApplyResult =
  | { ok: true; doc: VectorDoc; changed: string[]; renames: Record<string, string>; removed: string[] }
  | { ok: false; issues: Issue[] };

/** RFC 7396 JSON merge patch: null deletes, objects merge, everything else (arrays too) replaces. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> =
    target && typeof target === "object" && !Array.isArray(target) ? { ...(target as Record<string, unknown>) } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

function opLabel(op: EditOp, i: number): string {
  const id = "id" in op ? op.id : op.op === "add" ? op.layer?.id : op.op === "add_artboard" ? op.artboard?.id : op.op === "symbol" ? op.name : undefined;
  return `op ${i} (${op?.op ?? "?"}${id ? ` "${id}"` : ""})`;
}

/**
 * Applies ops in order to a copy of doc, then validates the result once. All or nothing: any
 * failure returns every issue (each prefixed with the op it came from) and leaves doc untouched.
 */
export function applyOps(doc: VectorDoc, ops: EditOp[]): ApplyResult {
  const next: VectorDoc = structuredClone(doc);
  next.artboards ??= [];
  const issues: Issue[] = [];
  const touched = new Map<string, number>();
  const renames: Record<string, string> = {};
  const fail = (i: number, message: string) => issues.push({ path: `ops[${i}]`, code: "bad_op", message: `${opLabel(ops[i], i)}: ${message}` });
  const exists = (id: string) => allIds(next).includes(id);
  const hint = (id: string) => { const s = didYouMean(next, id); return s.length ? ` (did you mean ${s.map((x) => `"${x}"`).join(", ")}?)` : ""; };

  /** Where a layer goes: before/after a layer, or the front of an artboard. */
  const place = (i: number, w: Where, to?: "front" | "back"): { artboard: Artboard; index: number } | null => {
    const anchorId = w.after ?? w.before;
    if (anchorId != null) {
      const loc = findLayer(next, anchorId);
      if (!loc) { fail(i, `${w.after != null ? "after" : "before"}: no layer "${anchorId}"${hint(anchorId)}`); return null; }
      if (w.artboard != null && w.artboard !== loc.artboard.id) { fail(i, `"${anchorId}" is in artboard "${loc.artboard.id}", not "${w.artboard}"`); return null; }
      return { artboard: loc.artboard, index: loc.index + (w.after != null ? 1 : 0) };
    }
    let ab: Artboard | undefined;
    if (w.artboard != null) {
      ab = findArtboard(next, w.artboard);
      if (!ab) { fail(i, `no artboard "${w.artboard}"${hint(w.artboard)}`); return null; }
    } else if (next.artboards.length === 1) ab = next.artboards[0];
    else if (!next.artboards.length) { fail(i, `the doc has no artboards yet; add one with {"op": "add_artboard", "artboard": {"id", "size": [w, h], "layers": []}}`); return null; }
    else { fail(i, `the doc has ${next.artboards.length} artboards; say which with artboard (${next.artboards.map((a) => a.id).join(", ")})`); return null; }
    ab.layers ??= [];
    return { artboard: ab, index: to === "back" ? 0 : ab.layers.length };
  };

  if (!Array.isArray(ops) || ops.length === 0) return { ok: false, issues: [{ path: "ops", code: "bad_op", message: "ops must be a non-empty array" }] };

  ops.forEach((op, i) => {
    switch (op?.op) {
      case "update": {
        if (!op.set || typeof op.set !== "object" || Array.isArray(op.set)) return fail(i, "set must be an object of fields to change");
        if ("id" in op.set || "type" in op.set) return fail(i, "set can't change id or type; use rename for the id, replace for the type");
        const ab = findArtboard(next, op.id);
        if (ab) {
          if ("layers" in op.set) return fail(i, "set can't change an artboard's layers; add, move or remove them");
          const { layers, ...head } = ab;
          next.artboards[next.artboards.indexOf(ab)] = { ...(mergePatch(head, op.set) as Omit<Artboard, "layers">), layers };
          touched.set(op.id, i);
          return;
        }
        const loc = findLayer(next, op.id);
        if (!loc) return fail(i, `no layer or artboard "${op.id}"${hint(op.id)}`);
        loc.artboard.layers[loc.index] = mergePatch(loc.layer, op.set) as Layer;
        touched.set(op.id, i);
        return;
      }
      case "replace": {
        const loc = findLayer(next, op.id);
        if (!loc) return fail(i, `no layer "${op.id}"${hint(op.id)}`);
        if (!op.layer || typeof op.layer !== "object") return fail(i, "layer must be the whole new layer object");
        if (op.layer.id != null && op.layer.id !== op.id) return fail(i, `layer.id "${op.layer.id}" must equal id "${op.id}" (use rename to change ids)`);
        loc.artboard.layers[loc.index] = { ...op.layer, id: op.id };
        touched.set(op.id, i);
        return;
      }
      case "add": {
        const l = op.layer;
        if (!l || typeof l !== "object") return fail(i, "layer is required");
        if (typeof l.id === "string" && exists(l.id)) return fail(i, `id "${l.id}" is already used`);
        const p = place(i, op);
        if (!p) return;
        p.artboard.layers.splice(p.index, 0, l);
        touched.set(l.id, i);
        return;
      }
      case "move": {
        const loc = findLayer(next, op.id);
        if (!loc) return fail(i, `no layer "${op.id}"${hint(op.id)}`);
        if ((op.after ?? op.before) === op.id) return fail(i, "can't move a layer relative to itself");
        if (op.after == null && op.before == null && op.to == null && op.artboard == null) return fail(i, 'say where: after, before, to ("front" | "back") or artboard');
        loc.artboard.layers.splice(loc.index, 1);
        const p = place(i, { artboard: op.artboard ?? (op.after ?? op.before ? undefined : loc.artboard.id), after: op.after, before: op.before }, op.to);
        if (!p) return;
        p.artboard.layers.splice(p.index, 0, loc.layer);
        touched.set(op.id, i);
        return;
      }
      case "add_artboard": {
        const a = op.artboard;
        if (!a || typeof a !== "object") return fail(i, "artboard is required: {id, size: [w, h], layers: [...]}");
        if (typeof a.id === "string" && exists(a.id)) return fail(i, `id "${a.id}" is already used`);
        next.artboards.push({ ...a, layers: a.layers ?? [] });
        touched.set(a.id, i);
        for (const l of a.layers ?? []) touched.set(l?.id, i);
        return;
      }
      case "remove": {
        const ai = next.artboards.findIndex((a) => a.id === op.id);
        if (ai >= 0) {
          next.artboards.splice(ai, 1);
          return;
        }
        const loc = findLayer(next, op.id);
        if (!loc) return fail(i, `no layer or artboard "${op.id}"${hint(op.id)}`);
        loc.artboard.layers.splice(loc.index, 1);
        return;
      }
      case "rename": {
        if (typeof op.to !== "string" || !ID_RE.test(op.to)) return fail(i, `to ${JSON.stringify(op.to)} must be a lowercase slug (a-z, 0-9, -), starting with a letter`);
        if (op.to === op.id) return fail(i, "to is the same as id");
        if (exists(op.to)) return fail(i, `id "${op.to}" is already used`);
        const ab = findArtboard(next, op.id);
        const loc = ab ? undefined : findLayer(next, op.id);
        if (!ab && !loc) return fail(i, `no layer or artboard "${op.id}"${hint(op.id)}`);
        if (ab) ab.id = op.to;
        else {
          loc!.layer.id = op.to;
          // rewrite every compound layer that draws it
          for (const l of loc!.artboard.layers) if (kindOf(l)?.rename?.(l, op.id, op.to)) touched.set(l.id, i);
        }
        let origin = op.id;
        for (const [from, to] of Object.entries(renames)) if (to === op.id) origin = from;
        if (origin !== op.id) delete renames[origin];
        renames[origin] = op.to;
        touched.set(op.to, i);
        return;
      }
      case "symbol": {
        const syms = (next.symbols ??= {});
        if (typeof op.name !== "string") return fail(i, "name is the symbol's name");
        if (op.symbol === undefined && op.to == null) return fail(i, 'pass symbol ({size?, layers}; null deletes it) and/or to (a new name)');
        let name = op.name;
        if (op.to != null) {
          if (!(name in syms)) return fail(i, `no symbol "${name}" to rename (symbols: ${Object.keys(syms).join(", ") || "none"})`);
          if (typeof op.to !== "string" || !ID_RE.test(op.to)) return fail(i, `to ${JSON.stringify(op.to)} must be a lowercase slug`);
          if (op.to in syms) return fail(i, `symbol "${op.to}" already exists`);
          syms[op.to] = syms[name];
          delete syms[name];
          const lists = [...next.artboards.map((a) => a.layers ?? []), ...Object.values(syms).map((s) => s?.layers ?? [])];
          for (const layers of lists) for (const l of layers) if (l?.type === "use" && l.symbol === name) { l.symbol = op.to; touched.set(l.id, i); }
          name = op.to;
        }
        if (op.symbol === null) {
          if (!(name in syms)) return fail(i, `no symbol "${name}" to delete`);
          delete syms[name];
        } else if (op.symbol !== undefined) {
          if (!op.symbol || typeof op.symbol !== "object" || !Array.isArray(op.symbol.layers)) return fail(i, "symbol must be {size?: [w, h], layers: [...]} (or null to delete it)");
          syms[name] = op.symbol;
        }
        if (!Object.keys(syms).length) delete next.symbols;
        return;
      }
      default:
        return fail(i, `unknown op ${JSON.stringify((op as { op?: unknown })?.op)} (expected update, replace, add, move, add_artboard, remove, rename, symbol)`);
    }
  });
  if (issues.length) return { ok: false, issues };

  for (const iss of validate(next)) {
    const id = idAtPath(next, iss.path);
    if (id != null && touched.has(id)) {
      const i = touched.get(id)!;
      issues.push({ ...iss, message: `${opLabel(ops[i], i)}: ${iss.message}` });
    } else issues.push(iss);
  }
  if (issues.length) return { ok: false, issues };

  const d = diff(doc, next);
  const renamedFrom = new Set(Object.keys(renames));
  return { ok: true, doc: next, changed: [...d.added, ...d.changed], renames, removed: d.removed.filter((id) => !renamedFrom.has(id)) };
}

function idAtPath(doc: VectorDoc, path: string): string | undefined {
  const m = /^artboards\[(\d+)\](?:\.layers\[(\d+)\])?/.exec(path);
  if (!m) return undefined;
  const a = doc.artboards?.[Number(m[1])];
  return m[2] != null ? a?.layers?.[Number(m[2])]?.id : a?.id;
}

// ---------- did you mean ----------

function lev(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}

/** Up to 3 existing ids close to `id` (edit distance, prefix or substring). */
export function didYouMean(doc: VectorDoc, id: string): string[] {
  const q = String(id ?? "").toLowerCase();
  if (!q) return [];
  return allIds(doc)
    .map((c) => ({ c, d: lev(q, c) - (c.startsWith(q) || q.startsWith(c) ? 1.5 : c.includes(q) || q.includes(c) ? 1 : 0) }))
    .filter((x) => x.c !== q && x.d <= Math.max(2, Math.floor(q.length / 3)))
    .sort((a, b) => a.d - b.d || a.c.localeCompare(b.c))
    .slice(0, 3)
    .map((x) => x.c);
}
