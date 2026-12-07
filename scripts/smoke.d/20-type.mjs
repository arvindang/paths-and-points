// Type: OpenType shaping (ligatures, features), variable axes, type on a path, area type.
export const tools = [];

export async function run({ call, raw, ok, base, UA }) {
  const doc = {
    fonts: { serif: { family: "Fraunces" } },
    artboards: [{
      id: "type", size: [1000, 800], background: "#f6f1e7", layers: [
        { id: "liga", type: "text", text: "office", at: [40, 120], font: "serif", size: 96 },
        { id: "plain", type: "text", text: "office", at: [40, 240], font: "serif", size: 96, features: { liga: false } },
        { id: "light", type: "text", text: "Hamburg", at: [520, 120], font: { family: "Fraunces", axes: { wght: 150 } }, size: 80 },
        { id: "heavy", type: "text", text: "Hamburg", at: [520, 240], font: { family: "Fraunces", axes: { wght: 900 } }, size: 80 },
        { id: "ring", type: "ellipse", center: [250, 530], radius: 160 },
        { id: "around", type: "text", text: "TYPE ON A PATH · TYPE ON A PATH · ", at: [0, 0], font: { family: "Inter", weight: 700 }, size: 26, tracking: 40, on: "ring", align: "justify", fill: "#c2410c" },
        { id: "column", type: "text", text: "Area type wraps lines to the width of its box and justifies them when asked. Whatever doesn't fit the height is overset: not drawn, and reported back.", at: [520, 330], box: [420, 150], align: "justify", font: { family: "Inter", axes: { wght: 420 } }, size: 30, leading: 38 },
      ],
    }],
  };
  const made = await call("create_doc", { name: "Type", doc });
  const link = made.doc_link;
  const warnings = String(made.warnings);
  ok(made.version === 1 && !warnings.includes("isn't loaded") && !warnings.includes("couldn't"), `a type specimen renders (${link})`);

  // ligatures: "office" is o, ffi, c, e; glyph numbers count characters, so later glyphs keep their numbers
  const lig = await call("resolve", { link: `${link}#liga.glyph:2,liga.glyph:3,liga.glyph:5,plain.glyph:3,liga` });
  const [ffi, inside, c, f2, ligLayer] = lig.refs;
  ok(ffi.kind === "glyph" && ffi.chars === "ffi" && ffi.n === 2, "an ffi ligature is one glyph with three characters");
  ok(inside.status === "ok" && inside.n === 2 && /part of glyph 2/.test(inside.note ?? ""), "a character inside a ligature resolves to the ligature");
  ok(c.chars === "c" && f2.chars === "f", "glyph numbers stay the character numbers with or without ligatures");
  ok(ligLayer.glyphs.length === 4 && ligLayer.text.features.includes("liga"), "facts list the font's OpenType features");
  const plain = await call("resolve", { link: `${link}#plain` });
  ok(plain.refs[0].glyphs.length === 6, "features: {liga: false} sets office as six glyphs");

  // variable axes: wght changes the outlines
  const ax = await call("resolve", { link: `${link}#light.glyph:1,heavy.glyph:1,heavy` });
  const [lightH, heavyH, heavy] = ax.refs;
  ok(heavyH.bounds.w > lightH.bounds.w + 3, `wght 900 draws a wider H than wght 150 (${lightH.bounds.w} → ${heavyH.bounds.w})`);
  ok(heavy.text.axes?.wght === 900 && /variable/.test(heavy.text.font), `the variable instance is reported (${heavy.text.font})`);
  const fonts = await call("find_fonts", { query: "fraunces" });
  const fr = fonts.families.find((f) => f.family === "Fraunces");
  ok(fr?.axes?.wght?.min === 100 && fr.axes.wght.max === 900 && fr.axes.opsz, "find_fonts reports variable axes and ranges");
  const badAxis = await call("edit_layers", { link, ops: [{ op: "update", id: "light", set: { font: { family: "Fraunces", axes: { weight: 300 } } } }] }, true);
  ok(badAxis.includes("axis tags are 4 letters"), "a malformed axis is rejected before rendering");
  const wdth = await call("edit_layers", { link, ops: [{ op: "update", id: "light", set: { font: { family: "Fraunces", axes: { wght: 150, wdth: 80 } } } }] });
  ok(JSON.stringify(wdth.warnings).includes("no wdth axis"), "an axis the font doesn't have is a warning that lists its axes");

  // type on a path: glyphs follow the ellipse and turn with it
  const on = await call("resolve", { link: `${link}#around,ring` });
  const [around, ring] = on.refs;
  ok(around.text.path?.on === "ring" && around.text.path.length > 1000 && ring.in === "around", "type on a path takes the guide (it draws through the text)");
  const gl = around.glyphs;
  const top = gl.reduce((a, b) => (b.bounds.y < a.bounds.y ? b : a));
  const bottom = gl.reduce((a, b) => (b.bounds.y > a.bounds.y ? b : a));
  ok(top.bounds.y < 380 && bottom.bounds.y > 650 && gl.length === 24, `glyphs run all the way around the ring (y ${top.bounds.y} … ${bottom.bounds.y})`);
  const svg = await (await fetch(`${base}/api/docs/${link.split("/").pop()}/artboards/type.svg`, { headers: UA })).text();
  ok(svg.includes('data-ref="around.glyph:1"') && !svg.includes('data-ref="ring"'), "the guide isn't drawn; the glyphs are");

  // area type: wraps, justifies, reports overset text
  const area = await call("resolve", { link: `${link}#column` });
  const col = area.refs[0];
  ok(col.text.lines.length >= 3 && col.bounds.w <= 421 && col.bounds.x >= 519, `area type wraps to its box (${col.text.lines.length} lines, ${col.bounds.w} wide)`);
  ok(typeof col.text.overflow === "string" && col.text.overflow.endsWith("back.") && warnings.includes("don't fit the box"), "overset text is reported in facts and warnings");
  const full = col.text.lines.slice(0, -1).filter((l) => Math.abs(l.width - 420) < 0.5);
  ok(full.length >= 2, "justified lines fill the width");

  const png = await raw("render", { link, size: 800 });
  ok(png.content.some((x) => x.type === "image"), "the specimen rasterizes");
}
