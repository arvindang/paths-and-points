// Repeats: n instances of one earlier layer, along a line, on a grid or around a center.

import { type LayerBase, type Vec2, isNum, isVec } from "../base.ts";
import { type Matrix, IDENTITY, about, rotateM, translate } from "../geometry.ts";
import { type LayerKind, mapNode } from "./kind.ts";
import type { Layer } from "../schema.ts";

export interface RepeatLayer extends LayerBase {
  type: "repeat";
  of: string;
  linear?: { count: number; step: Vec2 };
  grid?: { count: Vec2; step: Vec2 };
  radial?: { count: number; center: Vec2; angle?: number };
}

function count(l: RepeatLayer): number {
  if (l.linear) return l.linear.count;
  if (l.grid) return l.grid.count[0] * l.grid.count[1];
  if (l.radial) return l.radial.count;
  return 1;
}

function instanceMatrix(l: RepeatLayer, i: number): Matrix {
  if (l.linear) return translate(l.linear.step[0] * i, l.linear.step[1] * i);
  if (l.grid) {
    const nx = l.grid.count[0];
    return translate(l.grid.step[0] * (i % nx), l.grid.step[1] * Math.floor(i / nx));
  }
  if (l.radial) {
    const sweep = l.radial.angle ?? 360;
    const n = l.radial.count;
    const step = Math.abs(sweep) >= 360 ? sweep / n : n > 1 ? sweep / (n - 1) : 0;
    return about(rotateM(step * i), l.radial.center);
  }
  return IDENTITY;
}

export const repeatKind: LayerKind<RepeatLayer> = {
  type: "repeat",
  doc: "- repeat {of: id, one of linear:{count, step:[dx,dy]} | grid:{count:[nx,ny], step:[dx,dy]} | radial:{count, center:[x,y], angle? (total sweep, default 360)}}. Instance n (from 1) is <id>:<n>.",
  keys: ["of", "linear", "grid", "radial", "count", "step", "angle"],
  parts: [],
  validate(l, c) {
    if (typeof l.of !== "string") return c.issue("of", "bad_param", `${c.label}: of must be one earlier layer id`);
    c.take(() => "of", [l.of]);
    const kinds = (["linear", "grid", "radial"] as const).filter((k) => l[k] != null);
    const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;
    if (kinds.length !== 1) c.issue("", "bad_param", `${c.label}: needs exactly one of linear, grid, radial`);
    else if (l.linear && (!ok(l.linear.count) || !isVec(l.linear.step))) c.issue("linear", "bad_param", `${c.label}: linear needs {count: 1–1000, step: [dx, dy]}`);
    else if (l.grid && (!Array.isArray(l.grid.count) || !l.grid.count.every(ok) || !isVec(l.grid.step))) c.issue("grid", "bad_param", `${c.label}: grid needs {count: [nx, ny], step: [dx, dy]}`);
    else if (l.radial && (!ok(l.radial.count) || !isVec(l.radial.center) || (l.radial.angle != null && !isNum(l.radial.angle)))) c.issue("radial", "bad_param", `${c.label}: radial needs {count: 1–1000, center: [x, y], angle?: degrees}`);
  },
  build(l, c) {
    const src = c.built.get(l.of)!;
    // instance wrappers carry the repeat's id for data-ref but none of its own style or transform
    const bare = { ...l, hidden: false, opacity: undefined, blend: undefined, shadow: undefined, blur: undefined, scale: undefined, rotate: undefined, move: undefined } as Layer;
    return {
      layer: l,
      ref: l.id,
      children: Array.from({ length: count(l) }, (_, i) => ({ layer: bare, ref: `${l.id}:${i + 1}`, children: [mapNode(src, instanceMatrix(l, i))] })),
    };
  },
  children: (l) => (typeof l.of === "string" ? [l.of] : []),
  rename(l, from, to) {
    if (l.of !== from) return false;
    l.of = to;
    return true;
  },
  instances: count,
};
