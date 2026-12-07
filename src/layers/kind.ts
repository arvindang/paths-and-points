// What a layer type plugs into: validation, the built node, ref parts, rename and default fill.
// A new layer type is one file in src/layers/ plus a line in src/layers/index.ts.

import type { Add, FontSpec, Issue, Paint, Part } from "../base.ts";
import type { Artboard, Layer, VectorDoc } from "../schema.ts";
import { type Box, type Geometry, type Matrix, bounds, isIdentity, transform, unionBox } from "../geometry.ts";
import { type FontSet, type SetText, moveGlyphs } from "../text.ts";

/** A layer built into drawable form, in artboard coordinates. */
export interface Node {
  layer: Layer;
  /** data-ref: the layer id, or <repeat>:<n> for an instance wrapper. */
  ref: string;
  geometry?: Geometry;
  fillRule?: "nonzero" | "evenodd";
  text?: SetText;
  children?: Node[];
  clip?: Node;
}

export function nodeBox(n: Node): Box | null {
  if (n.layer.hidden && n.ref === n.layer.id) return null;
  if (n.geometry) return bounds(n.geometry);
  if (n.text) return n.text.box;
  if (n.clip) return n.clip.geometry ? bounds(n.clip.geometry) : null;
  return unionBox((n.children ?? []).map(nodeBox));
}

export function mapNode(n: Node, m: Matrix): Node {
  if (isIdentity(m)) return n;
  return {
    ...n,
    ...(n.geometry ? { geometry: transform(n.geometry, m) } : {}),
    ...(n.text ? { text: moveGlyphs(n.text, (g) => transform(g, m)) } : {}),
    ...(n.children ? { children: n.children.map((c) => mapNode(c, m)) } : {}),
    ...(n.clip ? { clip: mapNode(n.clip, m) } : {}),
  };
}

export interface ValidateCtx {
  /** JSON path of the layer, e.g. artboards[0].layers[3]. */
  path: string;
  /** `type "id"`, for messages. */
  label: string;
  add: Add;
  /** Issue at path.key. */
  issue(key: string, code: Issue["code"], message: string): void;
  pos(key: string, v: unknown): void;
  vec(key: string, v: unknown): void;
  paint(key: string, p: unknown, label?: string): void;
  font(key: string, f: unknown): void;
  /** Claims earlier layers of the same artboard for a compound layer (forward, unknown and reused refs are issues). */
  take(key: (j: number) => string, ids: string[]): void;
  swatches: Record<string, string>;
  fonts: Record<string, FontSpec>;
}

export interface BuildCtx {
  doc: VectorDoc;
  fonts: FontSet;
  artboard: Artboard;
  /** Earlier layers of the artboard, already built (for compound layers). */
  built: Map<string, Node>;
  warn(message: string): void;
}

export interface LayerKind<L extends Layer = Layer> {
  type: L["type"];
  /** Its line(s) in the format the agent reads (schemaDoc). */
  doc: string;
  /** Its own JSON keys, in the canonical order. */
  keys: string[];
  /** Ref parts it has: "anchor" (shapes) and/or "glyph" (text). */
  parts: Part[];
  validate(l: L, c: ValidateCtx): void;
  build(l: L, c: BuildCtx): Node;
  /** Fill when the layer sets none (default black). */
  defaultFill?(l: L): Paint | null;
  /** Earlier layers it draws through it (compound layers). */
  children?(l: L): string[];
  /** Rewrites refs to a renamed layer; true when it changed. */
  rename?(l: L, from: string, to: string): boolean;
  /** Repeat-like layers: how many instances (refs layer:n). */
  instances?(l: L): number;
}
