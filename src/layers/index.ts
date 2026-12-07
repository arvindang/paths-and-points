// The layer type registry. Add a type: write src/layers/<type>.ts, then add it to Layer and KINDS.

import type { LayerKind } from "./kind.ts";
import { type EllipseLayer, type LineLayer, type PolygonLayer, type RectLayer, type StarLayer, ellipseKind, lineKind, polygonKind, rectKind, starKind } from "./shapes.ts";
import { type PathLayer, pathKind } from "./path.ts";
import { type TextLayer, textKind } from "./text.ts";
import { type GroupLayer, groupKind } from "./group.ts";
import { type RepeatLayer, repeatKind } from "./repeat.ts";
import { type BooleanLayer, booleanKind } from "./boolean.ts";
import { type OffsetLayer, offsetKind } from "./offset.ts";
import { type OutlineLayer, outlineKind } from "./outline.ts";
import { type SimplifyLayer, simplifyKind } from "./simplify.ts";
import { type UseLayer, useKind } from "./use.ts";
import { type ImageLayer, imageKind } from "./image.ts";

export type Layer =
  | RectLayer
  | EllipseLayer
  | PolygonLayer
  | StarLayer
  | LineLayer
  | PathLayer
  | TextLayer
  | GroupLayer
  | RepeatLayer
  | BooleanLayer
  | OffsetLayer
  | OutlineLayer
  | SimplifyLayer
  | UseLayer
  | ImageLayer;
export type LayerType = Layer["type"];

type Registry = { [T in LayerType]: LayerKind<Extract<Layer, { type: T }>> };

export const KINDS: Registry = {
  rect: rectKind,
  ellipse: ellipseKind,
  polygon: polygonKind,
  star: starKind,
  line: lineKind,
  path: pathKind,
  text: textKind,
  group: groupKind,
  repeat: repeatKind,
  boolean: booleanKind,
  offset: offsetKind,
  outline: outlineKind,
  simplify: simplifyKind,
  use: useKind,
  image: imageKind,
};

export const LAYER_TYPES = Object.keys(KINDS) as LayerType[];

export const kindOf = (l: Layer): LayerKind => KINDS[l.type] as unknown as LayerKind;
