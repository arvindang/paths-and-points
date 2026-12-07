// Shared by the path-op layers (boolean, offset, outline, simplify): one earlier layer in `of`,
// and the style a result takes from its first source when it sets none.

import type { Paint, Stroke } from "../base.ts";
import type { Layer } from "../schema.ts";
import type { LayerKind, Node, ValidateCtx } from "./kind.ts";

type OfOne = Layer & { of: string };

export function takeOne(l: OfOne, c: ValidateCtx): boolean {
  if (typeof l.of !== "string") {
    c.issue("of", "bad_param", `${c.label}: of must be one earlier layer id`);
    return false;
  }
  c.take(() => "of", [l.of]);
  return true;
}

export const oneChild: Pick<LayerKind<OfOne>, "children" | "rename"> = {
  children: (l) => (typeof l.of === "string" ? [l.of] : []),
  rename(l, from, to) {
    if (l.of !== from) return false;
    l.of = to;
    return true;
  },
};

/**
 * The result node: its own geometry, the sources as children (so they keep facts and report where
 * they're drawn; a node with geometry never emits its children), and fill/stroke from the first
 * source unless the layer sets them.
 */
export function result(l: Layer, geometry: Node["geometry"], sources: Node[], style: { fill?: Paint | null; stroke?: Stroke | null } = sources[0]?.layer ?? {}): Node {
  const layer = { ...l } as Layer;
  if (l.fill === undefined && style.fill !== undefined) layer.fill = style.fill;
  if (l.stroke === undefined && style.stroke !== undefined) layer.stroke = style.stroke;
  return { layer, ref: l.id, geometry, children: sources };
}
