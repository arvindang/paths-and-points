// Features that meet: path ops, shaping and comments inside placed symbols.
export const tools = [];

export async function run({ call, ok }) {
  const doc = {
    fonts: { display: { family: "Fraunces", weight: 800 } },
    symbols: { badge: { size: [220, 80], layers: [
      { id: "pill", type: "rect", at: [0, 0], size: [220, 80], radius: 40 },
      { id: "label", type: "text", text: "office", at: [110, 54], font: "display", size: 40, align: "center", fill: "#fff" },
    ] } },
    artboards: [{ id: "cross", size: [800, 600], layers: [
      { id: "a", type: "ellipse", center: [300, 260], radius: 160 },
      { id: "b", type: "ellipse", center: [480, 260], radius: 160 },
      { id: "blob", type: "boolean", op: "union", of: ["a", "b"] },
      { id: "chip", type: "use", symbol: "badge", at: [80, 470] },
    ] }],
  };
  const made = await call("create_doc", { name: "Cross", doc });
  const link = made.doc_link;
  const res = await call("resolve", { link: `${link}#chip/label.glyph:2,blob.anchor:1` });
  ok(res.refs[0].chars === "ffi" && res.refs[1].kind === "anchor", "a ligature inside a symbol and a boolean's anchor resolve");
  const posted = await call("comment", { link: `${link}#chip/label.glyph:2`, text: "Tighter?" });
  const t1 = await call("resolve", { link: posted.comment_link });
  ok(JSON.stringify(t1).includes('"status":"ok"'), "a comment inside a placed symbol points at a live target");
  await call("edit_layers", { link, ops: [{ op: "rename", id: "chip", to: "tag" }] });
  const t2 = await call("resolve", { link: posted.comment_link });
  ok(JSON.stringify(t2).includes("tag/label.glyph:2"), "it follows a rename of the use layer");
}
