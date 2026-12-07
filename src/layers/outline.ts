// Outline stroke: the area an earlier layer's stroke covers, as a filled path.

import type { LayerBase } from "../base.ts";
import { strokeAreaOf, strokePaintOf, fromPaper } from "../pathops.ts";
import type { LayerKind } from "./kind.ts";
import { oneChild, result, takeOne } from "./of.ts";

export interface OutlineLayer extends LayerBase { type: "outline"; of: string }

export const outlineKind: LayerKind<OutlineLayer> = {
  type: "outline",
  doc: "- outline {of: id} → the source's stroke (width, cap, join, dash) as one filled path, filled with the stroke's color unless it sets fill",
  keys: ["of"],
  parts: ["anchor"],
  validate(l, c) {
    takeOne(l, c);
  },
  build(l, c) {
    const src = c.built.get(l.of)!;
    const area = strokeAreaOf(src);
    if (!area) c.warn(`${l.id}: "${l.of}" draws no stroke, so the outline is empty`);
    return result(l, fromPaper(area), [src], { fill: strokePaintOf(src) });
  },
  ...oneChild,
};
