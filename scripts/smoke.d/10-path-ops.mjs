// Path ops: boolean, offset, outline and simplify build real paths with bounds and anchors.
export const tools = [];

const near = (a, b, eps = 0.5) => Math.abs(a - b) <= eps;
const box = (b, x, y, w, h) => b && near(b.x, x) && near(b.y, y) && near(b.w, w) && near(b.h, h);

export async function run({ call, ok }) {
  const doc = {
    artboards: [{
      id: "ops", size: [600, 400], background: "#f4f1ea", layers: [
        { id: "sq", type: "rect", at: [40, 40], size: [100, 100], fill: "#e8562a" },
        { id: "dot", type: "ellipse", center: [140, 140], radius: 50 },
        { id: "merged", type: "boolean", op: "union", of: ["sq", "dot"] },
        { id: "a", type: "rect", at: [240, 40], size: [100, 100] },
        { id: "b", type: "rect", at: [290, 90], size: [100, 100] },
        { id: "bite", type: "boolean", op: "subtract", of: ["a", "b"], fill: "#1b1712" },
        { id: "c", type: "rect", at: [420, 40], size: [100, 100] },
        { id: "d", type: "rect", at: [470, 90], size: [100, 100] },
        { id: "both", type: "boolean", op: "intersect", of: ["c", "d"], fill: "#2a6fe8" },
        { id: "e", type: "rect", at: [420, 240], size: [60, 60] },
        { id: "f", type: "rect", at: [450, 270], size: [60, 60] },
        { id: "xor", type: "boolean", op: "exclude", of: ["e", "f"], fill: "#6b4fa0" },
        { id: "tile", type: "rect", at: [50, 260], size: [80, 80] },
        { id: "halo", type: "offset", of: "tile", distance: 12, join: "round", fill: "#f6b04a" },
        { id: "swoosh", type: "path", d: "M180 260 C 240 240 300 340 360 300", stroke: { color: "#1b1712", width: 10, cap: "round" } },
        { id: "swoosh-fill", type: "outline", of: "swoosh" },
        { id: "wobble", type: "path", d: "M180 360 L200 364 L220 356 L240 365 L260 355 L280 364 L300 356 L320 363 L340 357 L360 360", stroke: { color: "#2a6fe8", width: 3 } },
        { id: "calm", type: "simplify", of: "wobble", tolerance: 10 },
      ],
    }],
  };
  const made = await call("create_doc", { name: "Path ops", doc });
  ok(made.version === 1 && made.warnings === "none", "boolean, offset, outline and simplify validate and render");

  const res = await call("resolve", { link: `${made.doc_link}#merged,bite,both,xor,halo,swoosh-fill,calm,wobble,sq,merged.anchor:3` });
  const [merged, bite, both, xor, halo, outline, calm, wobble, sq, mergedAnchor] = res.refs;
  ok(box(merged.bounds, 40, 40, 150, 150) && merged.anchors.length === 7 && sq.in === "merged", "union: one path over both sources, which draw through it");
  ok(box(bite.bounds, 240, 40, 100, 100) && near(bite.area, 7500, 1) && bite.anchors.length === 6, "subtract: the first minus the rest, an L of 6 anchors");
  ok(box(both.bounds, 470, 90, 50, 50) && near(both.area, 2500, 1), "intersect: just the overlap");
  ok(box(xor.bounds, 420, 240, 90, 90) && near(xor.area, 5400, 1), "exclude: both minus the overlap");
  ok(box(halo.bounds, 38, 248, 104, 104), "offset grows the source by its distance");
  ok(outline.anchors.length >= 4 && near(outline.bounds.y, 255, 3) && outline.bounds.w > 185, "outline turns a stroke into a filled path around it");
  ok(calm.anchors.length < wobble.anchors.length && near(calm.bounds.x, 180), `simplify refits ${wobble.anchors.length} anchors as ${calm.anchors.length}`);
  ok(mergedAnchor.status === "ok" && mergedAnchor.kind === "anchor" && mergedAnchor.of === 7, "anchors of a result are linkable");

  const bad = await call("create_doc", { name: "Bad ops", doc: { artboards: [{ id: "bad", size: [100, 100], layers: [
    { id: "x", type: "boolean", op: "merge", of: ["later"] },
    { id: "later", type: "rect", at: [0, 0], size: [10, 10] },
    { id: "o", type: "offset", of: "later", distance: "far" },
  ] }] } }, true);
  const msg = JSON.stringify(bad);
  ok(/op must be/.test(msg) && /later/.test(msg) && /distance must be/.test(msg), "bad op, forward ref and bad distance are refused");
}
