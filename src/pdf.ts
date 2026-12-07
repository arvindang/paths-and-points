// Vector PDF from the built node tree: our geometry is already absolute lines and cubics and text
// is already outlines, so each node maps straight onto PDF path operators. No dependencies:
// solid and gradient paint (axial/radial shadings), strokes, opacity and blend modes (ExtGState,
// transparency groups), clips and images. Not carried over: blur and shadow filters, and the alpha
// of gradient stops. Environment-neutral (CompressionStream is a web standard).

import type { Artboard, Gradient, Layer, Paint, Stroke, VectorDoc } from "./schema.ts";
import { type Box, type Geometry, type Matrix, bounds, isIdentity } from "./geometry.ts";
import type { Node } from "./layers/kind.ts";
import { fillOf, gradientGeom } from "./render.ts";
import { type RGBA, parseColor } from "./color.ts";

/** An image ready for PDF: JPEG bytes as-is, or 8-bit RGB (and alpha) samples, already deflated. */
export type PdfImage =
  | { kind: "jpeg"; w: number; h: number; components: number; data: Uint8Array }
  | { kind: "raw"; w: number; h: number; rgb: Uint8Array; alpha?: Uint8Array };

export interface PdfPage { artboard: Artboard; nodes: Node[] }

/** CSS px → PDF points (96 px per inch, 72 pt per inch). */
const PT = 0.75;

const BLEND: Record<string, string> = {
  multiply: "Multiply", screen: "Screen", overlay: "Overlay", darken: "Darken", lighten: "Lighten", "color-dodge": "ColorDodge", "color-burn": "ColorBurn",
  "hard-light": "HardLight", "soft-light": "SoftLight", difference: "Difference", exclusion: "Exclusion", hue: "Hue", saturation: "Saturation", color: "Color", luminosity: "Luminosity",
};

const f = (v: number) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};
const nums = (a: number[]) => a.map(f).join(" ");
const pdfString = (s: string) => `(${s.replace(/[\\()]/g, (c) => "\\" + c).replace(/[^\x20-\x7e]/g, "?")})`;
const enc = new TextEncoder();

export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const s = new Response(bytes as Uint8Array<ArrayBuffer>).body!.pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

function pathOps(g: Geometry): string {
  const o: string[] = [];
  for (const s of g) {
    o.push(`${f(s.start[0])} ${f(s.start[1])} m`);
    for (const x of s.segs) o.push(x.t === "L" ? `${f(x.p[0])} ${f(x.p[1])} l` : `${nums([...x.c1, ...x.c2, ...x.p])} c`);
    if (s.closed) o.push("h");
  }
  return o.join("\n");
}

function imagesIn(nodes: Node[], out: Set<string>) {
  for (const n of nodes) {
    if (n.image?.place) out.add(n.image.src);
    if (n.children) imagesIn(n.children, out);
  }
}

/**
 * One page per artboard, sized in points (1 px = 0.75 pt). `image` supplies each image the pages use
 * (null: drawn as a placeholder). `title` goes in the document info.
 */
export async function writePdf(doc: VectorDoc, pages: PdfPage[], image: (src: string) => Promise<PdfImage | null>, title = "Paths & Points"): Promise<Uint8Array> {
  const objs: (Uint8Array | string)[] = [];
  const alloc = () => objs.push("") ;
  const set = (n: number, body: Uint8Array | string) => { objs[n - 1] = body; };
  const add = (body: string) => { const n = alloc(); set(n, body); return n; };
  const stream = (dict: string, data: Uint8Array) => {
    const head = enc.encode(`<< ${dict} /Length ${data.length} >>\nstream\n`);
    const tail = enc.encode("\nendstream");
    const out = new Uint8Array(head.length + data.length + tail.length);
    out.set(head);
    out.set(data, head.length);
    out.set(tail, head.length + data.length);
    return out;
  };
  const flate = async (dict: string, content: string) => stream(`${dict} /Filter /FlateDecode`, await deflate(enc.encode(content)));

  const catalog = alloc(), pagesRef = alloc(), resources = alloc();
  const extG = new Map<string, string>(), patterns: string[] = [], xobjects = new Map<string, string>();
  const forms: { n: number; content: string }[] = [];

  // images, once each across pages
  const srcs = new Set<string>();
  for (const p of pages) imagesIn(p.nodes, srcs);
  const imageName = new Map<string, string>();
  for (const src of srcs) {
    const im = await image(src);
    if (!im) continue;
    const name = `Im${imageName.size + 1}`;
    let n: number;
    if (im.kind === "jpeg") {
      const cs = im.components === 1 ? "/DeviceGray" : im.components === 4 ? "/DeviceCMYK /Decode [1 0 1 0 1 0 1 0]" : "/DeviceRGB";
      n = alloc();
      set(n, stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode`, im.data));
    } else {
      let smask = "";
      if (im.alpha) {
        const a = alloc();
        set(a, stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, im.alpha));
        smask = ` /SMask ${a} 0 R`;
      }
      n = alloc();
      set(n, stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode${smask}`, im.rgb));
    }
    xobjects.set(name, `${n} 0 R`);
    imageName.set(src, name);
  }

  const color = (c: string): RGBA => parseColor(doc.swatches?.[c] ?? c) ?? [0, 0, 0, 1];
  const gs = (ca: number, CA: number, blend?: string | null) => {
    const bm = blend && BLEND[blend] ? ` /BM /${BLEND[blend]}` : "";
    const key = `<< /Type /ExtGState /ca ${f(ca)} /CA ${f(CA)}${bm} >>`;
    let name = [...extG.entries()].find(([, v]) => v === key)?.[0];
    if (!name) extG.set((name = `GS${extG.size + 1}`), key);
    return `/${name} gs`;
  };

  function shadingFn(stops: [string, number][]): string {
    const s = [...stops].map(([c, o]) => [color(c), Math.min(1, Math.max(0, o))] as [RGBA, number]).sort((a, b) => a[1] - b[1]);
    if (s[0][1] > 0) s.unshift([s[0][0], 0]);
    if (s[s.length - 1][1] < 1) s.push([s[s.length - 1][0], 1]);
    const seg = (a: RGBA, b: RGBA) => `<< /FunctionType 2 /Domain [0 1] /C0 [${nums(a.slice(0, 3))}] /C1 [${nums(b.slice(0, 3))}] /N 1 >>`;
    if (s.length === 2) return seg(s[0][0], s[1][0]);
    const fns: string[] = [], bounds: number[] = [];
    for (let i = 0; i < s.length - 1; i++) {
      fns.push(seg(s[i][0], s[i + 1][0]));
      if (i > 0) bounds.push(Math.max(s[i][1], (bounds[bounds.length - 1] ?? 0) + 1e-5));
    }
    return `<< /FunctionType 3 /Domain [0 1] /Functions [${fns.join(" ")}] /Bounds [${nums(bounds)}] /Encode [${fns.map(() => "0 1").join(" ")}] >>`;
  }

  /** Sets fill (`stroke` false) or stroke paint; returns the paint's alpha. */
  function paint(p: Paint, box: Box | null, strokeSide: boolean, ctx: { matrix: Matrix }, out: string[]): number {
    if (typeof p === "string") {
      const [r, g, b, a] = color(p);
      out.push(`${nums([r, g, b])} ${strokeSide ? "RG" : "rg"}`);
      return a;
    }
    const geo = gradientGeom(p as Gradient, box);
    const fn = shadingFn(((p as Gradient).linear ?? (p as Gradient).radial)!.stops);
    const sh = "linear" in geo
      ? `<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [${nums(geo.linear)}] /Function ${fn} /Extend [true true] >>`
      : `<< /ShadingType 3 /ColorSpace /DeviceRGB /Coords [${nums([geo.radial[0], geo.radial[1], 0, ...geo.radial])}] /Function ${fn} /Extend [true true] >>`;
    const name = `P${patterns.length + 1}`;
    patterns.push(`/${name} << /Type /Pattern /PatternType 2 /Matrix [${nums(ctx.matrix)}] /Shading ${sh} >>`);
    out.push(strokeSide ? `/Pattern CS /${name} SCN` : `/Pattern cs /${name} scn`);
    return 1;
  }

  function strokeState(s: Stroke, out: string[]) {
    out.push(`${f(s.width ?? 1)} w 4 M`);
    if (s.cap) out.push(`${["butt", "round", "square"].indexOf(s.cap)} J`);
    if (s.join) out.push(`${["miter", "round", "bevel"].indexOf(s.join)} j`);
    if (s.dash?.length && s.dash.some((v) => v > 0)) out.push(`[${nums(s.dash.length % 2 ? [...s.dash, ...s.dash] : s.dash)}] 0 d`);
  }

  /** Fill and/or stroke `g` with a layer's paint. */
  function drawShape(l: Layer, g: Geometry, box: Box | null, evenodd: boolean, opacity: number, ctx: { matrix: Matrix }, out: string[], fillOverride?: Paint) {
    const fill = fillOverride ?? fillOf(l);
    const s = (l.stroke as Stroke | null | undefined) ?? null;
    const stroked = !!s && (s.width ?? 1) > 0;
    if (fill == null && !stroked) return;
    const o: string[] = [];
    const fa = fill != null ? paint(fill, box, false, ctx, o) : 1;
    let sa = 1;
    if (stroked) {
      sa = paint(s!.color, box, true, ctx, o);
      strokeState(s!, o);
    }
    if (opacity * fa < 1 || opacity * sa < 1) o.unshift(gs(opacity * fa, opacity * sa));
    const op = fill != null ? (stroked ? (evenodd ? "B*" : "B") : evenodd ? "f*" : "f") : "S";
    out.push("q", ...o, pathOps(g), op, "Q");
  }

  function node(n: Node, ctx: { matrix: Matrix }, out: string[]) {
    const l = n.layer;
    if (l.hidden && n.ref === l.id) return;
    const opacity = l.opacity ?? 1;
    const blend = l.blend && l.blend !== "normal" ? l.blend : null;
    if (n.geometry) {
      if (blend) out.push("q", gs(1, 1, blend));
      drawShape(l, n.geometry, bounds(n.geometry), n.fillRule === "evenodd", opacity, ctx, out);
      if (blend) out.push("Q");
      return;
    }
    if (n.text) {
      out.push("q");
      if (blend) out.push(gs(1, 1, blend));
      for (const g of n.text.glyphs) {
        if (g.override?.hidden) continue;
        drawShape(l, g.geometry, g.override?.fill ? g.box : n.text.box, false, opacity, ctx, out, g.override?.fill);
      }
      out.push("Q");
      return;
    }
    if (n.image) {
      const im = n.image;
      out.push("q");
      if (opacity < 1 || blend) out.push(gs(opacity, opacity, blend));
      if (!isIdentity(im.m)) out.push(`${nums(im.m)} cm`);
      const name = imageName.get(im.src);
      if (im.place && name) {
        const c = im.clip, p = im.place;
        out.push(`${nums([c.x, c.y, c.w, c.h])} re W n`, `${nums([p.w, 0, 0, -p.h, p.x, p.y + p.h])} cm`, `/${name} Do`);
      } else {
        const b = im.frame;
        out.push(`0.894 0.894 0.894 rg ${nums([b.x, b.y, b.w, b.h])} re f`, `0.627 0.627 0.627 RG 1 w ${f(b.x)} ${f(b.y)} m ${f(b.x + b.w)} ${f(b.y + b.h)} l ${f(b.x + b.w)} ${f(b.y)} m ${f(b.x)} ${f(b.y + b.h)} l S`);
      }
      out.push("Q");
      return;
    }
    // compound: clip, children; opacity and blend apply to the group as a whole
    const group = opacity < 1 || !!blend;
    const inner: string[] = [];
    const innerCtx = group ? { matrix: [1, 0, 0, 1, 0, 0] as Matrix } : ctx;
    if (n.clip?.geometry) inner.push(pathOps(n.clip.geometry), n.clip.fillRule === "evenodd" ? "W* n" : "W n");
    for (const c of n.children ?? []) node(c, innerCtx, inner);
    if (!group) {
      out.push("q", ...inner, "Q");
      return;
    }
    const fn = alloc();
    const name = `Fm${forms.length + 1}`;
    forms.push({ n: fn, content: inner.join("\n") });
    xobjects.set(name, `${fn} 0 R`);
    out.push("q", gs(opacity, opacity, blend), `/${name} Do`, "Q");
  }

  const pageRefs: number[] = [];
  const formBox: string[] = [];
  for (const { artboard: ab, nodes } of pages) {
    const [w, h] = ab.size;
    const base: Matrix = [PT, 0, 0, -PT, 0, h * PT];
    const out: string[] = [`${nums(base)} cm`];
    if (ab.background) {
      const [r, g, b, a] = color(ab.background);
      out.push("q", ...(a < 1 ? [gs(a, a)] : []), `${nums([r, g, b])} rg 0 0 ${f(w)} ${f(h)} re f`, "Q");
    }
    const before = forms.length;
    for (const n of nodes) node(n, { matrix: base }, out);
    for (let i = before; i < forms.length; i++) formBox[i] = `[0 0 ${f(w)} ${f(h)}]`;
    const contents = alloc();
    set(contents, await flate("", out.join("\n")));
    pageRefs.push(add(`<< /Type /Page /Parent ${pagesRef} 0 R /MediaBox [0 0 ${f(w * PT)} ${f(h * PT)}] /Resources ${resources} 0 R /Contents ${contents} 0 R >>`));
  }
  for (const [i, fm] of forms.entries()) {
    set(fm.n, await flate(`/Type /XObject /Subtype /Form /BBox ${formBox[i]} /Group << /S /Transparency /CS /DeviceRGB >> /Resources ${resources} 0 R`, fm.content));
  }
  const dict = (entries: string[]) => `<< ${entries.join(" ")} >>`;
  set(resources, `<< /ProcSet [/PDF /ImageC /ImageB] /ExtGState ${dict([...extG].map(([k, v]) => `/${k} ${v}`))} /Pattern ${dict(patterns)} /XObject ${dict([...xobjects].map(([k, v]) => `/${k} ${v}`))} >>`);
  set(pagesRef, `<< /Type /Pages /Kids [${pageRefs.map((p) => `${p} 0 R`).join(" ")}] /Count ${pageRefs.length} >>`);
  set(catalog, `<< /Type /Catalog /Pages ${pagesRef} 0 R >>`);
  const info = add(`<< /Title ${pdfString(title)} /Producer (Paths & Points) >>`);

  // file: header, objects, xref, trailer
  const chunks: Uint8Array[] = [new Uint8Array([...enc.encode("%PDF-1.7\n%"), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])];
  let offset = chunks[0].length;
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(offset);
    const parts = [enc.encode(`${i + 1} 0 obj\n`), typeof body === "string" ? enc.encode(body) : body, enc.encode("\nendobj\n")];
    for (const p of parts) { chunks.push(p); offset += p.length; }
  });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
  chunks.push(enc.encode(xref));
  const out = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
