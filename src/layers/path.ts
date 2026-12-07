// Free-form paths from SVG path data.

import { type LayerBase, LIMITS } from "../base.ts";
import { parsePath, pathDataError } from "../geometry.ts";
import type { LayerKind } from "./kind.ts";

export interface PathLayer extends LayerBase { type: "path"; d: string; fillRule?: "nonzero" | "evenodd" }

export const pathKind: LayerKind<PathLayer> = {
  type: "path",
  doc: '- path {d: SVG path data (M L H V C S Q T A Z, absolute or relative), fillRule?: "nonzero"|"evenodd"}',
  keys: ["d", "fillRule"],
  parts: ["anchor"],
  validate(l, c) {
    if (typeof l.d !== "string" || !l.d.trim()) c.issue("d", "bad_param", `${c.label}: d must be SVG path data`);
    else if (l.d.length > LIMITS.pathChars) c.issue("d", "too_big", `${c.label}: d is ${l.d.length} characters (limit ${LIMITS.pathChars})`);
    else {
      const e = pathDataError(l.d);
      if (e) c.issue("d", "bad_param", `${c.label}: ${e}`);
    }
    if (l.fillRule != null && l.fillRule !== "nonzero" && l.fillRule !== "evenodd") c.issue("fillRule", "bad_param", `${c.label}: fillRule must be nonzero or evenodd`);
  },
  build: (l) => ({ layer: l, ref: l.id, geometry: parsePath(l.d), ...(l.fillRule === "evenodd" ? { fillRule: "evenodd" as const } : {}) }),
  defaultFill: (l) => (l.stroke ? null : "#000"),
};
