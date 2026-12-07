// Groups: draw earlier layers through one layer, optionally clipped by one of them.

import type { LayerBase } from "../base.ts";
import type { LayerKind } from "./kind.ts";

export interface GroupLayer extends LayerBase { type: "group"; of: string[]; clip?: string }

export const groupKind: LayerKind<GroupLayer> = {
  type: "group",
  doc: "- group {of:[ids], clip?: id} (clip: one of the ids, used as a clipping mask)",
  keys: ["of", "clip"],
  parts: [],
  validate(l, c) {
    if (!Array.isArray(l.of) || l.of.length === 0) return c.issue("of", "bad_param", `${c.label}: of must list at least one earlier layer id`);
    c.take((j) => `of[${j}]`, l.of);
    if (l.clip != null && !l.of.includes(l.clip)) c.issue("clip", "bad_ref", `${c.label}: clip "${l.clip}" must be one of of`);
  },
  build(l, c) {
    const kids = l.of.map((id) => c.built.get(id)!).filter(Boolean);
    const clip = l.clip ? kids.find((k) => k.layer.id === l.clip) : undefined;
    if (clip && !clip.geometry) c.warn(`${l.id}: clip "${l.clip}" must be a shape or path; it was ignored`);
    return { layer: l, ref: l.id, children: kids.filter((k) => k !== clip), ...(clip?.geometry ? { clip } : {}) };
  },
  children: (l) => (Array.isArray(l.of) ? l.of : []),
  rename(l, from, to) {
    if (!Array.isArray(l.of) || !l.of.includes(from)) return false;
    l.of = l.of.map((x) => (x === from ? to : x));
    if (l.clip === from) l.clip = to;
    return true;
  },
};
