// Booleans: union, subtract, intersect or exclude earlier layers into one path.

import type { LayerBase } from "../base.ts";
import { type BoolOp, BOOL_OPS, areaOf, boolean } from "../pathops.ts";
import type { LayerKind } from "./kind.ts";
import { result } from "./of.ts";

export interface BooleanLayer extends LayerBase { type: "boolean"; op: BoolOp; of: string[] }

export const booleanKind: LayerKind<BooleanLayer> = {
  type: "boolean",
  doc: "- boolean {op: union|subtract|intersect|exclude, of:[ids]} → one path (subtract: the first minus the rest). Groups, repeats and text count as the area they fill. Path ops (boolean, offset, outline, simplify) leave their sources editable; unset fill and stroke come from the first source.",
  keys: ["op", "of"],
  parts: ["anchor"],
  validate(l, c) {
    if (!BOOL_OPS.includes(l.op)) c.issue("op", "bad_param", `${c.label}: op must be ${BOOL_OPS.join(", ")}`);
    if (!Array.isArray(l.of) || l.of.length === 0) return c.issue("of", "bad_param", `${c.label}: of must list at least one earlier layer id`);
    c.take((j) => `of[${j}]`, l.of);
  },
  build(l, c) {
    const kids = l.of.map((id) => c.built.get(id)!).filter(Boolean);
    return result(l, boolean(l.op, kids.map(areaOf)), kids);
  },
  defaultFill: (l) => (l.stroke ? null : "#000"),
  children: (l) => (Array.isArray(l.of) ? l.of : []),
  rename(l, from, to) {
    if (!Array.isArray(l.of) || !l.of.includes(from)) return false;
    l.of = l.of.map((x) => (x === from ? to : x));
    return true;
  },
};
