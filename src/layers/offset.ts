// Offset: grow or shrink an earlier layer's outline by a distance.

import { type LayerBase, LIMITS, isNum } from "../base.ts";
import { type Join, offset } from "../pathops.ts";
import type { LayerKind } from "./kind.ts";
import { oneChild, result, takeOne } from "./of.ts";

export interface OffsetLayer extends LayerBase { type: "offset"; of: string; distance: number; join?: Join }

const JOINS: Join[] = ["miter", "round", "bevel"];

export const offsetKind: LayerKind<OffsetLayer> = {
  type: "offset",
  doc: "- offset {of: id, distance (px; negative insets), join?: miter|round|bevel} → one path. An open path moves sideways instead.",
  keys: ["of", "distance", "join"],
  parts: ["anchor"],
  validate(l, c) {
    takeOne(l, c);
    if (!isNum(l.distance) || Math.abs(l.distance) > LIMITS.side) c.issue("distance", "bad_param", `${c.label}: distance must be a number of px (negative insets)`);
    if (l.join != null && !JOINS.includes(l.join)) c.issue("join", "bad_param", `${c.label}: join must be miter, round or bevel`);
  },
  build(l, c) {
    const src = c.built.get(l.of)!;
    return result(l, offset(src, l.distance, l.join ?? "miter"), [src]);
  },
  defaultFill: (l) => (l.stroke ? null : "#000"),
  ...oneChild,
};
