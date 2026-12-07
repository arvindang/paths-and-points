// Symbols (use layers, refs into them, editing once), uploaded images, and vector PDF export.
import { deflateSync, inflateSync } from "node:zlib";

export const tools = ["add_image"];

// ---------- tiny PNG codec (8-bit RGBA, enough for test images and resvg output) ----------

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function encodePng(w, h, pixel) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(pixel(x, y)).copy(raw, y * (w * 4 + 1) + 1 + x * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
function decodePng(buf) {
  let i = 8, w = 0, h = 0;
  const idat = [];
  while (i < buf.length) {
    const len = buf.readUInt32BE(i), type = buf.toString("latin1", i + 4, i + 8);
    if (type === "IHDR") { w = buf.readUInt32BE(i + 8); h = buf.readUInt32BE(i + 12); }
    if (type === "IDAT") idat.push(buf.subarray(i + 8, i + 8 + len));
    i += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = w * 4, px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x], a = x >= 4 ? px[y * stride + x - 4] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = x >= 4 && y ? px[(y - 1) * stride + x - 4] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      px[y * stride + x] = (v + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][ft]) & 0xff;
    }
  }
  return { w, h, at: (x, y) => [...px.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)] };
}

/** The decompressed streams of a PDF, as latin1 text. */
function pdfStreams(buf) {
  const out = [];
  const s = buf.toString("latin1");
  for (const m of s.matchAll(/\d+ 0 obj\n<<((?:(?!endobj)[\s\S])*?)>>\nstream\n/g)) {
    const len = Number(/\/Length (\d+)/.exec(m[1])?.[1]);
    const start = m.index + m[0].length;
    const data = buf.subarray(start, start + len);
    out.push({ dict: m[1], text: m[1].includes("/FlateDecode") && !m[1].includes("/Subtype /Image") ? inflateSync(data).toString("latin1") : "" });
  }
  return out;
}

export async function run({ call, raw, ok, base, UA, link: posterLink }) {
  // ---------- symbols ----------

  const doc = {
    symbols: {
      pin: {
        size: [40, 40],
        layers: [
          { id: "dot", type: "ellipse", center: [20, 20], radius: 12, fill: "#1b1712" },
          { id: "label", type: "text", text: "A", at: [20, 25], font: { family: "Inter", weight: 700 }, size: 14, align: "center", fill: "#ffffff" },
          { id: "ring", type: "group", of: ["dot", "label"] },
        ],
      },
      card: { layers: [{ id: "bg", type: "rect", at: [0, 0], size: [100, 60], fill: "#eeeeee" }, { id: "mark", type: "use", symbol: "pin", at: [10, 10] }] },
    },
    artboards: [{
      id: "map", size: [400, 300], background: "#fafafa", layers: [
        { id: "dot", type: "rect", at: [0, 290], size: [10, 10] },
        { id: "home", type: "use", symbol: "pin", at: [40, 40] },
        { id: "work", type: "use", symbol: "pin", at: [200, 120], scale: 2, overrides: { label: { text: "B" }, dot: { fill: "#e8562a" } } },
        { id: "legend", type: "use", symbol: "card", at: [280, 220] },
      ],
    }],
  };
  const made = await call("create_doc", { name: "Assets", doc });
  const link = made.doc_link, id = link.split("/").pop();
  ok(made.warnings === "none", `a doc with symbols, uses and a nested use renders cleanly (${JSON.stringify(made.warnings)})`);
  const index = made.artboards[0].layers;
  ok(index.find((l) => l.id === "home").symbol === "pin" && index.find((l) => l.id === "dot").type === "rect", 'uses report their symbol; the doc id "dot" doesn\'t clash with the symbol\'s "dot"');

  const r1 = await call("resolve", { link: `${link}#home,work,home/dot.anchor:1,work/label.glyph:1,legend/mark/dot,home/ring,home/nope` });
  const [home, work, anchor, glyph, nested, ring, nope] = r1.refs;
  ok(home.kind === "layer" && home.bounds.w === 24 && home.bounds.x === 48 && home.symbol === "pin", `facts give each use its bounds (home ${JSON.stringify(home.bounds)})`);
  ok(work.bounds.w === 48, `a scaled use scales about its symbol box (work ${JSON.stringify(work.bounds)})`);
  ok(anchor.kind === "anchor" && anchor.at[0] === 60 && anchor.symbol === "pin" && anchor.placed_by === "home", "refs reach inside a placed symbol: use/id.anchor:k");
  ok(glyph.kind === "glyph" && glyph.chars === "B", "a use's text override shows in its glyph ref");
  ok(nested.status === "ok" && nested.bounds.x === 298, "nested uses resolve as use/use/id");
  ok(ring.contains?.join() === "home/dot,home/label", "compound layers inside a symbol contain prefixed refs");
  ok(nope.status === "unknown" && JSON.stringify(r1.edit_scope.sort()) === JSON.stringify(["home", "legend", "work"]), "an unknown inner id is refused; edit_scope names the uses");

  const edited = await call("edit_layers", { link, ops: [{ op: "symbol", name: "pin", symbol: { ...doc.symbols.pin, layers: [{ ...doc.symbols.pin.layers[0], radius: 16 }, ...doc.symbols.pin.layers.slice(1)] } }] });
  const ch = edited.saved.changed;
  ok(["home", "work", "legend", "symbols.pin"].every((x) => ch.includes(x)) && !ch.includes("dot"), `editing a symbol reports every use that draws it (${ch.join(", ")})`);
  const r2 = await call("resolve", { link: `${link}?v=1#home,work` });
  ok(r2.refs[0].bounds.w === 32 && r2.refs[1].bounds.w === 64 && r2.refs[0].changed_since_seen === true, "both uses change with the symbol");

  const ren = await call("edit_layers", { link, ops: [{ op: "rename", id: "home", to: "house" }, { op: "symbol", name: "pin", to: "marker" }] });
  ok(ren.saved.renamed?.home === "house", "renaming a use records the alias");
  const r3 = await call("resolve", { link: `${link}#home/dot` });
  ok(r3.refs[0].status === "renamed" && r3.refs[0].now === "house/dot", "links into a renamed use follow it");
  const got = await call("get_doc", { link });
  ok(got.json.symbols.marker && !got.json.symbols.pin && got.json.symbols.card.layers[1].symbol === "marker" && got.json.artboards[0].layers.every((l) => l.type !== "use" || l.symbol !== "pin"), "renaming a symbol rewrites every use, in symbols too");
  const loop = await call("edit_layers", { link, ops: [{ op: "symbol", name: "marker", symbol: { layers: [{ id: "c", type: "use", symbol: "card", at: [0, 0] }] } }] }, true);
  ok(loop.includes("places itself"), "a symbol that places itself is refused");

  // ---------- images ----------

  const photo = encodePng(4, 2, (x) => (x < 2 ? [230, 30, 30, 255] : [30, 30, 230, 255]));
  const up = await call("add_image", { link, data: photo.toString("base64") });
  ok(/^[0-9a-f]{24}$/.test(up.src) && up.width === 4 && up.height === 2 && up.type === "image/png", `add_image stores a PNG by content hash (${up.src})`);
  const again = await call("add_image", { link, data: `data:image/png;base64,${photo.toString("base64")}` });
  ok(again.src === up.src && again.already_uploaded, "the same bytes get the same src");
  const svgUp = await call("add_image", { link, data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64") }, true);
  ok(svgUp.includes("SVG isn't accepted"), "SVG uploads are refused");
  const webp = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"), Buffer.alloc(24)]);
  const webpUp = await call("add_image", { link, data: webp.toString("base64") }, true);
  ok(webpUp.includes("Convert it to PNG or JPEG"), "WebP is refused with a way forward (PNG export and PDF can't decode it yet)");
  const junk = await call("add_image", { link, data: Buffer.from("hello world, not an image at all").toString("base64") }, true);
  ok(junk.includes("Not a PNG or JPEG"), "non-images are refused by their bytes");
  const viaUrl = await call("add_image", { link, url: `${base}/api/docs/${id}/assets/${up.src}` });
  ok(viaUrl.src === up.src, "add_image fetches a URL");

  const placed = await call("edit_layers", {
    link,
    ops: [
      { op: "add", layer: { id: "photo", type: "image", at: [100, 20], size: [80, 80], src: up.src, fit: "cover" } },
      { op: "add", layer: { id: "lens", type: "ellipse", center: [140, 60], radius: 40 } },
      { op: "add", layer: { id: "framed", type: "group", of: ["photo", "lens"], clip: "lens" } },
      { op: "add", layer: { id: "strip", type: "image", at: [10, 200], size: [80, 20], src: up.src, fit: "fill", crop: [0, 0, 2, 2] } },
    ],
  });
  ok(placed.warnings === "none", `image layers (cover, a crop, a group clip) render cleanly (${JSON.stringify(placed.warnings)})`);
  const img = await call("resolve", { link: `${link}#photo,strip` });
  ok(img.refs[0].bounds.w === 80 && img.refs[0].image?.src === up.src && img.refs[0].in === "framed", "an image's facts give its frame and src");

  const shot = await raw("render", { link: `${link}#photo`, size: 256 });
  const png = decodePng(Buffer.from(shot.content.find((c) => c.type === "image").data, "base64"));
  const [lr, , lb] = png.at(Math.round(png.w * 0.4), Math.round(png.h / 2)), [rr, , rb] = png.at(Math.round(png.w * 0.6), Math.round(png.h / 2));
  ok(lr > 180 && lb < 90 && rb > 180 && rr < 90, `render draws the uploaded image (left ${lr},${lb} right ${rr},${rb})`);

  const state = await (await fetch(`${base}/api/docs/${id}`, { headers: UA })).json();
  ok(state.render.artboards[0].svg.includes(`href="/api/docs/${id}/assets/${up.src}"`), "the viewer gets images by URL");
  const asset = await fetch(`${base}/api/docs/${id}/assets/${up.src}`, { headers: UA });
  ok(asset.headers.get("content-type") === "image/png" && Buffer.compare(Buffer.from(await asset.arrayBuffer()), photo) === 0, "the asset URL serves the original bytes");
  const svgOut = await (await fetch(`${base}/api/docs/${id}/artboards/map.svg`, { headers: UA })).text();
  ok(svgOut.includes('href="data:image/png;base64,') && !svgOut.includes("asset:"), "SVG export embeds images as data URIs");
  const upRest = await fetch(`${base}/api/docs/${id}/assets`, { method: "POST", headers: { ...UA, "Content-Type": "image/png" }, body: photo });
  ok(upRest.status === 200 && (await upRest.json()).src === up.src, "the REST upload endpoint takes raw bytes");

  // ---------- PDF ----------

  const pdfRes = await fetch(`${base}/api/docs/${id}/artboards/map.pdf`, { headers: UA });
  const pdf = Buffer.from(await pdfRes.arrayBuffer());
  ok(pdfRes.headers.get("content-type") === "application/pdf" && pdf.subarray(0, 5).toString() === "%PDF-" && pdf.toString("latin1").trimEnd().endsWith("%%EOF"), "artboard PDF export returns a PDF");
  const streams = pdfStreams(pdf);
  const page = streams.map((s) => s.text).join("\n");
  ok(/ c\n/.test(page) && / re W n/.test(page) && /\/Im1 Do/.test(page), "the PDF draws vector curves, clips and the image");
  ok(streams.filter((s) => s.dict.includes("/Subtype /Image")).length === 1 && !/\/Width (?!4 )\d+/.test(streams.filter((s) => s.dict.includes("/Subtype /Image")).map((s) => s.dict).join()), "the image is embedded once at its own resolution (not a page raster)");

  await call("edit_layers", { link, ops: [{ op: "add_artboard", artboard: { id: "back", size: [200, 100], layers: [{ id: "veil", type: "rect", at: [0, 0], size: [200, 100], fill: "#000", opacity: 0.4 }, { id: "stamp", type: "use", symbol: "marker", at: [80, 30], opacity: 0.5 }] } }] });
  const all = Buffer.from(await (await fetch(`${base}/api/docs/${id}/artboards.pdf`, { headers: UA })).arrayBuffer());
  const pages = all.toString("latin1").match(/\/Type \/Page(?!s)/g)?.length;
  ok(pages === 2, `the all-artboards PDF has a page per artboard (${pages})`);
  const allText = pdfStreams(all).map((s) => s.dict + s.text).join("\n");
  ok(/\/ca 0\.4/.test(all.toString("latin1")) && /\/Subtype \/Form/.test(allText) && /\/Fm1 Do/.test(allText), "opacity survives (a fill alpha, and a transparency group for a faded use)");

  const posterId = posterLink.split("/").pop();
  const poster = Buffer.from(await (await fetch(`${base}/api/docs/${posterId}/artboards/poster.pdf`, { headers: UA })).arrayBuffer());
  ok(/\/ShadingType 2/.test(poster.toString("latin1")) && /\/MediaBox \[0 0 900 1200\]/.test(poster.toString("latin1")), "gradients survive as PDF shadings; pages are sized in points");
}
