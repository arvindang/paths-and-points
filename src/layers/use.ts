// Symbol instances: a `use` places a doc-level symbol (defined once in doc.symbols). Editing the
// symbol changes every use. Layers inside a placed symbol are addressed as <use>/<inner id>.

import { type LayerBase, type Paint, type Stroke, type Vec2, isNum, isVec } from "../base.ts";
import { translate } from "../geometry.ts";
import { type LayerKind, mapNode } from "./kind.ts";
import type { Layer } from "../schema.ts";

/** Per-instance changes to one layer of the symbol, keyed by its id in the symbol. */
export interface UseOverride { fill?: Paint | null; stroke?: Stroke | null; opacity?: number; hidden?: boolean; text?: string }
export interface UseLayer extends LayerBase { type: "use"; symbol: string; at: Vec2; overrides?: Record<string, UseOverride> }

const OVERRIDE_KEYS = ["fill", "stroke", "opacity", "hidden", "text"];

export const useKind: LayerKind<UseLayer> = {
  type: "use",
  doc: '- use {symbol: name, at:[x,y] (where the symbol\'s origin lands), overrides?: {"<id in the symbol>": {fill?, stroke?, opacity?, hidden?, text?}}}: an instance of a symbol. scale/rotate pivot about the symbol\'s size box when it has one. Its layers are refs <use>/<id>.',
  keys: ["symbol", "at", "overrides"],
  parts: [],
  validate(l, c) {
    c.vec("at", l.at);
    const sym = typeof l.symbol === "string" ? c.symbols[l.symbol] : undefined;
    if (!sym) {
      const names = Object.keys(c.symbols);
      return c.issue("symbol", "unknown_ref", `${c.label}: no symbol ${JSON.stringify(l.symbol)} in symbols (${names.join(", ") || "none defined"})`);
    }
    if (l.overrides == null) return;
    if (typeof l.overrides !== "object" || Array.isArray(l.overrides)) return c.issue("overrides", "bad_param", `${c.label}: overrides must be {"<id in the symbol>": {fill?, stroke?, opacity?, hidden?, text?}}`);
    const inner = new Map((Array.isArray(sym.layers) ? sym.layers : []).map((x) => [x?.id, x] as const));
    for (const [id, o] of Object.entries(l.overrides)) {
      const k = `overrides.${id}`;
      const target = inner.get(id);
      if (!target) { c.issue(k, "unknown_ref", `${c.label}: symbol "${l.symbol}" has no layer "${id}" (it has ${[...inner.keys()].join(", ") || "none"})`); continue; }
      if (!o || typeof o !== "object" || Array.isArray(o)) { c.issue(k, "bad_param", `${c.label}: override "${id}" must be {fill?, stroke?, opacity?, hidden?, text?}`); continue; }
      const extra = Object.keys(o).filter((x) => !OVERRIDE_KEYS.includes(x));
      if (extra.length) c.issue(k, "bad_param", `${c.label}: override "${id}" can set ${OVERRIDE_KEYS.join(", ")}, not ${extra.join(", ")}`);
      if (o.fill != null) c.paint(`${k}.fill`, o.fill);
      if (o.stroke != null) {
        if (typeof o.stroke !== "object" || o.stroke.color == null) c.issue(`${k}.stroke`, "bad_param", `${c.label}: override stroke must be {color, width?, …}`);
        else {
          c.paint(`${k}.stroke.color`, o.stroke.color);
          if (o.stroke.width != null && (!isNum(o.stroke.width) || o.stroke.width < 0)) c.issue(`${k}.stroke.width`, "bad_param", `${c.label}: stroke width must be ≥ 0`);
        }
      }
      if (o.opacity != null && (!isNum(o.opacity) || o.opacity < 0 || o.opacity > 1)) c.issue(`${k}.opacity`, "bad_param", `${c.label}: opacity must be 0–1`);
      if (o.hidden != null && typeof o.hidden !== "boolean") c.issue(`${k}.hidden`, "bad_param", `${c.label}: hidden must be true or false`);
      if (o.text != null && (target.type !== "text" || typeof o.text !== "string" || !o.text.length)) c.issue(`${k}.text`, "bad_param", `${c.label}: text overrides a text layer's text with a non-empty string`);
    }
  },
  build(l, c) {
    const sym = c.doc.symbols?.[l.symbol];
    if (!sym) {
      c.warn(`${l.id}: no symbol "${l.symbol}"`);
      return { layer: l, ref: l.id, children: [] };
    }
    const layers = sym.layers.map((x) => (l.overrides?.[x.id] ? ({ ...x, ...l.overrides[x.id] } as Layer) : x));
    const m = translate(l.at[0], l.at[1]);
    return {
      layer: l,
      ref: l.id,
      children: c.buildLayers(layers, `${l.id}/`).map((n) => mapNode(n, m)),
      ...(isVec(sym.size) ? { frame: { x: l.at[0], y: l.at[1], w: sym.size[0], h: sym.size[1] } } : {}),
    };
  },
  facts: (l) => ({ symbol: l.symbol }),
};
