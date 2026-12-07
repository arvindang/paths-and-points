// Images: an uploaded asset (PNG or JPEG; see src/assets.ts) fitted into a frame.

import { type LayerBase, type Vec2, SRC_RE, isNum, isVec } from "../base.ts";
import { IDENTITY } from "../geometry.ts";
import type { LayerKind } from "./kind.ts";

export interface ImageLayer extends LayerBase {
  type: "image";
  at: Vec2;
  size: Vec2;
  /** The asset id add_image returned. */
  src: string;
  /** How the (cropped) image fills the frame. Default cover. */
  fit?: "cover" | "contain" | "fill";
  /** [x, y, w, h] of the source to use, in its own pixels. */
  crop?: [number, number, number, number];
}

export const imageKind: LayerKind<ImageLayer> = {
  type: "image",
  doc: '- image {at:[x,y], size:[w,h], src: asset id from add_image, fit?: "cover" (default) | "contain" | "fill", crop?: [x,y,w,h] in source pixels}. Clip one with a group like any layer.',
  keys: ["at", "size", "src", "fit", "crop"],
  parts: [],
  validate(l, c) {
    c.vec("at", l.at);
    if (!isVec(l.size) || l.size.some((v) => v <= 0)) c.issue("size", "bad_param", `${c.label}: size must be [w, h], each > 0`);
    if (typeof l.src !== "string" || !SRC_RE.test(l.src)) c.issue("src", "bad_param", `${c.label}: src must be an asset id from add_image (24 hex characters), got ${JSON.stringify(l.src)}`);
    if (l.fit != null && !["cover", "contain", "fill"].includes(l.fit)) c.issue("fit", "bad_param", `${c.label}: fit must be cover, contain or fill`);
    if (l.crop != null && (!Array.isArray(l.crop) || l.crop.length !== 4 || !l.crop.every(isNum) || l.crop[0] < 0 || l.crop[1] < 0 || l.crop[2] <= 0 || l.crop[3] <= 0)) {
      c.issue("crop", "bad_param", `${c.label}: crop must be [x, y, w, h] in source pixels (x, y ≥ 0; w, h > 0)`);
    }
  },
  build(l, c) {
    const frame = { x: l.at[0], y: l.at[1], w: l.size[0], h: l.size[1] };
    const a = c.assets.get(l.src);
    if (!a) {
      c.warn(`${l.id}: image "${l.src}" isn't uploaded to this doc (add it with add_image); drawn as a placeholder`);
      return { layer: l, ref: l.id, image: { src: l.src, m: IDENTITY, frame, place: null, clip: frame } };
    }
    let [cx, cy, cw, ch] = l.crop ?? [0, 0, a.w, a.h];
    cx = Math.min(cx, a.w - 1); cy = Math.min(cy, a.h - 1);
    cw = Math.min(cw, a.w - cx); ch = Math.min(ch, a.h - cy);
    if (l.crop && (cx + cw < l.crop[0] + l.crop[2] || cy + ch < l.crop[1] + l.crop[3])) c.warn(`${l.id}: crop goes past the image (${a.w}×${a.h}); clamped`);
    let sx = frame.w / cw, sy = frame.h / ch;
    const fit = l.fit ?? "cover";
    if (fit === "cover") sx = sy = Math.max(sx, sy);
    else if (fit === "contain") sx = sy = Math.min(sx, sy);
    const dw = cw * sx, dh = ch * sy;
    const ox = frame.x + (frame.w - dw) / 2, oy = frame.y + (frame.h - dh) / 2;
    const place = { x: ox - cx * sx, y: oy - cy * sy, w: a.w * sx, h: a.h * sy };
    // what shows: the drawn crop, inside the frame
    const x0 = Math.max(ox, frame.x), y0 = Math.max(oy, frame.y);
    const clip = { x: x0, y: y0, w: Math.min(ox + dw, frame.x + frame.w) - x0, h: Math.min(oy + dh, frame.y + frame.h) - y0 };
    return { layer: l, ref: l.id, image: { src: l.src, type: a.type, m: IDENTITY, frame, place, clip } };
  },
  defaultFill: () => null,
  facts: (l, n) => ({ image: { src: l.src, fit: l.fit ?? "cover", ...(n.image?.place ? {} : { missing: true }) } }),
};
