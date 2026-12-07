// Primitive shapes: rect, ellipse, polygon, star, line.

import { type LayerBase, type Vec2, isNum, isVec } from "../base.ts";
import { ellipse, line, polygon, radialPoints, rect } from "../geometry.ts";
import type { LayerKind } from "./kind.ts";

export interface RectLayer extends LayerBase { type: "rect"; at: Vec2; size: Vec2; radius?: number }
export interface EllipseLayer extends LayerBase { type: "ellipse"; center: Vec2; radius: number | Vec2 }
export interface PolygonLayer extends LayerBase { type: "polygon"; center: Vec2; radius: number; sides: number }
export interface StarLayer extends LayerBase { type: "star"; center: Vec2; radius: number; inner: number; points: number }
export interface LineLayer extends LayerBase { type: "line"; from: Vec2; to: Vec2 }

export const rectKind: LayerKind<RectLayer> = {
  type: "rect",
  doc: "- rect {at:[x,y] (top-left), size:[w,h], radius?}",
  keys: ["at", "size", "radius"],
  parts: ["anchor"],
  validate(l, c) {
    c.vec("at", l.at);
    if (!isVec(l.size) || l.size.some((v) => v <= 0)) c.issue("size", "bad_param", `${c.label}: size must be [w, h], each > 0`);
    if (l.radius != null && (!isNum(l.radius) || l.radius < 0)) c.issue("radius", "bad_param", `${c.label}: radius must be ≥ 0`);
  },
  build: (l) => ({ layer: l, ref: l.id, geometry: rect(l.at, l.size, l.radius ?? 0) }),
};

export const ellipseKind: LayerKind<EllipseLayer> = {
  type: "ellipse",
  doc: "- ellipse {center:[x,y], radius: r | [rx,ry]}",
  keys: ["center", "radius"],
  parts: ["anchor"],
  validate(l, c) {
    c.vec("center", l.center);
    if (!(isNum(l.radius) && l.radius > 0) && !(isVec(l.radius) && l.radius.every((v) => v > 0))) c.issue("radius", "bad_param", `${c.label}: radius must be r or [rx, ry], > 0`);
  },
  build: (l) => ({
    layer: l,
    ref: l.id,
    geometry: Array.isArray(l.radius) ? ellipse(l.center, l.radius[0], l.radius[1]) : ellipse(l.center, l.radius, l.radius),
  }),
};

export const polygonKind: LayerKind<PolygonLayer> = {
  type: "polygon",
  doc: "- polygon {center, radius, sides} · star {center, radius, inner, points}",
  keys: ["center", "radius", "sides"],
  parts: ["anchor"],
  validate(l, c) {
    c.vec("center", l.center);
    c.pos("radius", l.radius);
    if (!Number.isInteger(l.sides) || l.sides < 3 || l.sides > 360) c.issue("sides", "bad_param", `${c.label}: sides must be an integer 3–360`);
  },
  build: (l) => ({ layer: l, ref: l.id, geometry: polygon(radialPoints(l.center, [l.radius], l.sides)) }),
};

export const starKind: LayerKind<StarLayer> = {
  type: "star",
  doc: "",
  keys: ["center", "radius", "inner", "points"],
  parts: ["anchor"],
  validate(l, c) {
    c.vec("center", l.center);
    c.pos("radius", l.radius);
    c.pos("inner", l.inner);
    if (!Number.isInteger(l.points) || l.points < 2 || l.points > 360) c.issue("points", "bad_param", `${c.label}: points must be an integer 2–360`);
  },
  build: (l) => ({ layer: l, ref: l.id, geometry: polygon(radialPoints(l.center, [l.radius, l.inner], l.points)) }),
};

export const lineKind: LayerKind<LineLayer> = {
  type: "line",
  doc: "- line {from:[x,y], to:[x,y]} (stroke only)",
  keys: ["from", "to"],
  parts: ["anchor"],
  validate(l, c) {
    c.vec("from", l.from);
    c.vec("to", l.to);
  },
  build: (l) => ({ layer: l, ref: l.id, geometry: line(l.from, l.to) }),
  defaultFill: () => null,
};
