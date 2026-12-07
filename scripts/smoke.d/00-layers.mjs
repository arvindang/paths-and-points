// Layer kinds through the registry: every type validates, builds and reports its ref parts.
export const tools = [];

export async function run({ call, ok }) {
  const doc = {
    artboards: [{
      id: "kinds", size: [400, 200], layers: [
        { id: "r", type: "rect", at: [10, 10], size: [40, 40], radius: 6 },
        { id: "e", type: "ellipse", center: [80, 30], radius: [20, 12] },
        { id: "poly", type: "polygon", center: [130, 30], radius: 20, sides: 6 },
        { id: "st", type: "star", center: [180, 30], radius: 20, inner: 9, points: 5 },
        { id: "ln", type: "line", from: [10, 80], to: [200, 80], stroke: { color: "#000", width: 2 } },
        { id: "pa", type: "path", d: "M220 10 h40 v40 h-40 z M230 20 h20 v20 h-20 z", fillRule: "evenodd" },
        { id: "grp", type: "group", of: ["r", "e"], clip: "r" },
        { id: "row", type: "repeat", of: "poly", grid: { count: [2, 2], step: [10, 10] } },
      ],
    }],
  };
  const made = await call("create_doc", { name: "Kinds", doc });
  ok(made.version === 1 && made.warnings === "none", "every layer kind validates and renders");
  const res = await call("resolve", { link: `${made.doc_link}#st.anchor:10,pa.anchor:8,row:4,grp.anchor:1,ln.glyph:1` });
  const [star, path, inst, grpAnchor, lineGlyph] = res.refs;
  ok(star.kind === "anchor" && path.kind === "anchor" && inst.kind === "instance", "anchors and grid instances resolve");
  ok(grpAnchor.status !== "ok" && lineGlyph.status !== "ok", "parts a kind doesn't have are refused");
}
