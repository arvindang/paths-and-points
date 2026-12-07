// Simplify: refit an earlier layer's paths with fewer anchors.

import { type LayerBase, isNum } from "../base.ts";
import { outlineOf, simplify } from "../pathops.ts";
import type { LayerKind } from "./kind.ts";
import { oneChild, result, takeOne } from "./of.ts";

export interface SimplifyLayer extends LayerBase { type: "simplify"; of: string; tolerance?: number }

export const simplifyKind: LayerKind<SimplifyLayer> = {
  type: "simplify",
  doc: "- simplify {of: id, tolerance? (px the curve may move, default 2.5)} → the same paths refit with fewer anchors",
  keys: ["of", "tolerance"],
  parts: ["anchor"],
  validate(l, c) {
    takeOne(l, c);
    if (l.tolerance != null && (!isNum(l.tolerance) || l.tolerance <= 0 || l.tolerance > 100)) c.issue("tolerance", "bad_param", `${c.label}: tolerance must be > 0 and ≤ 100 px`);
  },
  build(l, c) {
    const src = c.built.get(l.of)!;
    return { ...result(l, simplify(outlineOf(src), l.tolerance ?? 2.5), [src]), ...(src.fillRule ? { fillRule: src.fillRule } : {}) };
  },
  defaultFill: (l) => (l.stroke ? null : "#000"),
  ...oneChild,
};
