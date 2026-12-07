// The viewer: artboards rendered by the Worker, inlined as SVG on a pan/zoom stage. People select
// layers, glyphs and anchors and copy links to them; the agent's edits arrive over the WebSocket.
// Comments, notes, history and compare live in their own modules (web/collab.ts), built on ViewerHost.
import { MOD, rememberDoc, type ViewerHost } from "./host";
import { initCollab } from "./collab";

type Vec2 = [number, number];
interface Box { x: number; y: number; w: number; h: number }
interface Anchor { at: Vec2; in?: Vec2; out?: Vec2; subpath: number }
interface Facts {
  kind: "artboard" | "layer";
  id: string;
  type: string;
  artboard: string;
  bounds: Box | null;
  hidden?: boolean;
  in?: string;
  contains?: string[];
  instances?: { n: number; bounds: Box | null }[];
  anchors?: Anchor[];
  area?: number;
  text?: { font: string; lines: { text: string; width: number; baseline: number }[] };
  glyphs?: { n: number; chars: string; line: number; bounds: Box | null }[];
  symbol?: string;
  image?: { src: string; fit: string; missing?: boolean };
}
interface Rendered { artboards: { id: string; name?: string; size: Vec2; svg: string }[]; facts: Record<string, Facts>; warnings: string[] }
interface DocState {
  id: string;
  name: string;
  version: number;
  /** The doc's current version (version is a past one while pinned). */
  latest: number;
  status: "ready" | "working";
  task: string | null;
  scope: string[];
  doc: { artboards: { id: string; background?: string; layers: { id: string; type: string; size?: number; name?: string }[] }[] };
  render: Rendered;
}
type ServerMessage =
  | { type: "doc"; version: number }
  | { type: "claim"; status: "ready" | "working"; task: string | null; scope: string[] }
  | { type: "name"; name: string };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const SVGNS = "http://www.w3.org/2000/svg";
const docId = location.pathname.split("/")[2];

const stage = $("stage"), world = $("world"), overlay = $("overlay") as unknown as SVGSVGElement;
const layerList = $("layerList"), inspector = $("inspector"), toastEl = $("toast");
const narrow = matchMedia("(max-width: 720px)");
const coarse = matchMedia("(pointer: coarse)");

let state: DocState | null = null;
let selection: string[] = [];
let hover: string | null = null;
const hiddenInView = new Set<string>();
const origins = new Map<string, Vec2>();
const view = { x: 0, y: 0, z: 1 };
let fitted = false;
const query = new URLSearchParams(location.search);
/** ?v=N&pin: viewing vN read-only (history). A plain ?v=N is only the version a link was copied at. */
let pinned: number | null = query.has("pin") && Number(query.get("v")) >= 0 && query.get("v") ? Number(query.get("v")) : null;
const bus = new EventTarget();
const emit = (type: string, detail?: unknown) => bus.dispatchEvent(new CustomEvent(type, { detail }));
const keyHooks: ((e: KeyboardEvent) => boolean)[] = [];
const clickHooks: ((e: PointerEvent, t: Element) => boolean)[] = [];

// ---------- refs ----------

const REF_RE = /^([a-z][a-z0-9-]{0,47}(?:\/[a-z][a-z0-9-]{0,47}){0,7})(?::([1-9][0-9]{0,3}))?(?:\.(anchor|glyph):([1-9][0-9]{0,4}))?$/;
const parseRef = (s: string) => {
  const m = REF_RE.exec(s);
  return m ? { id: m[1], instance: m[2] ? Number(m[2]) : undefined, part: m[3] as "anchor" | "glyph" | undefined, index: m[4] ? Number(m[4]) : undefined } : null;
};

/** The glyph a glyph number points at: numbers count visible characters, and a ligature covers all of its characters'. */
const glyphAt = (gs: Facts["glyphs"], k: number) => gs?.find((g) => g.n === k) ?? gs?.find((g) => k > g.n && k < g.n + [...g.chars].length);

/** A ref's box in world units (artboards side by side), or null. */
function refBox(ref: string): Box | null {
  const r = parseRef(ref);
  const f = r && state?.render.facts[r.id];
  if (!r || !f) return null;
  const o = origins.get(f.artboard);
  if (!o) return null;
  let b: Box | null = f.bounds;
  if (r.instance) b = f.instances?.[r.instance - 1]?.bounds ?? null;
  else if (r.part === "glyph") b = glyphAt(f.glyphs, r.index!)?.bounds ?? null;
  else if (r.part === "anchor") {
    const a = f.anchors?.[r.index! - 1];
    b = a ? { x: a.at[0], y: a.at[1], w: 0, h: 0 } : null;
  }
  return b ? { x: b.x + o[0], y: b.y + o[1], w: b.w, h: b.h } : null;
}

// ---------- load + render ----------

async function load() {
  const res = await fetch(`/api/docs/${docId}${pinned != null ? `?v=${pinned}` : ""}`);
  if (!res.ok) {
    document.body.innerHTML = `<main class="home-main"><h1>Doc not found</h1><p>Check the link, or <a href="/">start a new one</a>.</p></main>`;
    document.body.classList.add("home");
    return;
  }
  state = (await res.json()) as DocState;
  if (pinned != null && state.version !== pinned) pinned = null;
  draw();
}

function draw() {
  if (!state) return;
  document.title = `${state.name} · Paths & Points`;
  rememberDoc(docId, state.name);
  const name = $<HTMLInputElement>("docName");
  if (document.activeElement !== name) name.value = state.name;
  $("version").textContent = pinned != null ? `v${state.version} of ${state.latest}` : `v${state.version}`;
  document.body.classList.toggle("pinned", pinned != null);
  const r = state.render;
  // artboards side by side
  origins.clear();
  const tallest = Math.max(0, ...r.artboards.map((a) => a.size[1]));
  const gap = Math.max(80, tallest * 0.08);
  let x = 0;
  world.replaceChildren(
    ...r.artboards.map((ab) => {
      origins.set(ab.id, [x, 0]);
      const el = document.createElement("div");
      const bg = state!.doc.artboards.find((a) => a.id === ab.id)?.background;
      el.className = `artboard${bg ? "" : " transparent"}`;
      el.dataset.artboard = ab.id;
      Object.assign(el.style, { left: `${x}px`, top: "0px", width: `${ab.size[0]}px`, height: `${ab.size[1]}px` });
      el.innerHTML = ab.svg; // generated by our Worker from validated data
      const label = document.createElement("div");
      label.className = "artboard-label";
      label.textContent = ab.name ? `${ab.name} · ${ab.id}` : ab.id;
      label.dataset.ref = ab.id;
      el.append(label);
      x += ab.size[0] + gap;
      return el;
    }),
  );
  $("empty").hidden = r.artboards.length > 0;
  for (const id of hiddenInView) applyHidden(id);
  // drop refs that no longer exist
  selection = selection.filter((s) => refBox(s) || state!.render.facts[parseRef(s)?.id ?? ""]);
  if (!fitted && r.artboards.length) {
    fitted = true;
    const focus = selection.length ? union(selection.map(refBox)) : null;
    fit(focus ? pad(focus, Math.max(focus.w, focus.h) * 1.5 + 80) : null);
  }
  applyView();
  drawLayers();
  drawWorking();
  update();
  emit("draw");
}

const union = (bs: (Box | null)[]) => {
  const b = bs.filter((x): x is Box => !!x);
  if (!b.length) return null;
  const x0 = Math.min(...b.map((v) => v.x)), y0 = Math.min(...b.map((v) => v.y));
  return { x: x0, y: y0, w: Math.max(...b.map((v) => v.x + v.w)) - x0, h: Math.max(...b.map((v) => v.y + v.h)) - y0 };
};
const pad = (b: Box, p: number): Box => ({ x: b.x - p, y: b.y - p, w: b.w + 2 * p, h: b.h + 2 * p });

// ---------- view ----------

function applyView() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
  for (const l of world.querySelectorAll<HTMLElement>(".artboard-label")) l.style.transform = `scale(${1 / view.z})`;
  drawOverlay();
}

function fit(box: Box | null = null) {
  const all = box ?? union(state?.render.artboards.map((a) => ({ x: origins.get(a.id)![0], y: -30, w: a.size[0], h: a.size[1] + 30 })) ?? []);
  if (!all) return;
  const rect = stage.getBoundingClientRect();
  const m = 48;
  view.z = Math.min((rect.width - 2 * m) / all.w, (rect.height - 2 * m - 24) / all.h, 8);
  view.x = (rect.width - all.w * view.z) / 2 - all.x * view.z;
  view.y = (rect.height - 24 - all.h * view.z) / 2 - all.y * view.z;
  applyView();
}

function zoomAt(factor: number, sx: number, sy: number) {
  const z = Math.min(64, Math.max(0.02, view.z * factor));
  const k = z / view.z;
  view.x = sx - (sx - view.x) * k;
  view.y = sy - (sy - view.y) * k;
  view.z = z;
  applyView();
}

const toScreen = (b: Box): Box => ({ x: b.x * view.z + view.x, y: b.y * view.z + view.y, w: b.w * view.z, h: b.h * view.z });

// ---------- overlay ----------

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function boxEl(b: Box, cls: string) {
  const s = toScreen(b);
  const p = 2;
  return el("rect", { x: s.x - p, y: s.y - p, width: Math.max(0, s.w) + 2 * p, height: Math.max(0, s.h) + 2 * p, class: cls, rx: 2 });
}

function tag(b: Box, text: string) {
  const s = toScreen(b);
  const g = el("g", {});
  const w = text.length * 6.6 + 10;
  g.append(el("rect", { x: s.x - 2, y: s.y - 22, width: w, height: 18, rx: 3, class: "tag" }));
  const t = el("text", { x: s.x + 3, y: s.y - 9, class: "tag-text" });
  t.textContent = text;
  g.append(t);
  return g;
}

function drawOverlay() {
  overlay.replaceChildren();
  if (!state) return;
  if (state.status === "working") for (const ref of state.scope) {
    const b = refBox(ref);
    if (b) overlay.append(boxEl(b, "scope"));
  }
  if (hover && !selection.includes(hover)) {
    const b = refBox(hover);
    if (b) overlay.append(boxEl(b, "hover"));
  }
  for (const ref of selection) {
    const r = parseRef(ref);
    const b = refBox(ref);
    if (!b || r?.part === "anchor") continue;
    overlay.append(boxEl(b, "sel"));
  }
  // anchors of a single selected shape (or of the shape an anchor belongs to)
  const one = selection.length === 1 ? parseRef(selection[0]) : null;
  const f = one && !one.instance ? state.render.facts[one.id] : null;
  if (f?.anchors && f.anchors.length <= 600 && (!one!.part || one!.part === "anchor")) {
    const o = origins.get(f.artboard)!;
    const sp = (p: Vec2) => [(p[0] + o[0]) * view.z + view.x, (p[1] + o[1]) * view.z + view.y];
    f.anchors.forEach((a, i) => {
      const [x, y] = sp(a.at);
      const on = one!.part === "anchor" && one!.index === i + 1;
      if (on) for (const h of [a.in, a.out]) {
        if (!h) continue;
        const [hx, hy] = sp(h);
        overlay.append(el("line", { x1: x, y1: y, x2: hx, y2: hy, class: "handle" }), el("circle", { cx: hx, cy: hy, r: 2.5, class: "handle-dot" }));
      }
      const r = el("rect", { x: x - 4, y: y - 4, width: 8, height: 8, class: `anchor${on ? " on" : ""}` });
      r.dataset.ref = `${one!.id}.anchor:${i + 1}`;
      if (coarse.matches) {
        const hit = el("rect", { x: x - 14, y: y - 14, width: 28, height: 28, class: "anchor hit" });
        hit.dataset.ref = r.dataset.ref;
        overlay.append(hit);
      }
      overlay.append(r);
    });
  }
  if (selection.length === 1) {
    const b = refBox(selection[0]);
    if (b) overlay.append(tag(b, `#${selection[0]}`));
  }
  emit("view");
}

// ---------- layers panel ----------

const ICON: Record<string, string> = { rect: "▭", ellipse: "◯", polygon: "⬡", star: "☆", line: "╱", path: "✎", text: "T", group: "▤", repeat: "⁂", boolean: "⊕", offset: "⧈", outline: "▢", simplify: "∿", use: "◈", image: "▨" };

function drawLayers() {
  if (!state) return;
  const rows: HTMLElement[] = [];
  const facts = state.render.facts;
  const scope = new Set(state.status === "working" ? state.scope.map((s) => parseRef(s)?.id) : []);
  const row = (id: string, depth: number) => {
    const f = facts[id];
    if (!f) return;
    const r = document.createElement("div");
    r.className = "row";
    r.dataset.ref = id;
    r.style.setProperty("--depth", String(depth));
    if (selection.some((s) => parseRef(s)?.id === id)) r.classList.add("selected");
    if (scope.has(id)) r.classList.add("scope");
    if (hiddenInView.has(id) || f.hidden) r.classList.add("off");
    const t = document.createElement("span");
    t.className = "type";
    t.textContent = ICON[f.type] ?? "•";
    t.title = f.type;
    const n = document.createElement("span");
    n.className = "name";
    n.textContent = id.slice(id.lastIndexOf("/") + 1); // inside a placed symbol, the row's depth already says whose it is
    n.title = id;
    const eye = document.createElement("button");
    eye.className = "eye";
    eye.textContent = hiddenInView.has(id) ? "◌" : "●";
    eye.title = f.hidden ? "Hidden in the doc" : "Hide in this view only (Shift+H)";
    eye.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleHidden([id]);
    });
    r.append(t, n, eye);
    rows.push(r);
    for (const c of [...(f.contains ?? [])].reverse()) row(c, depth + 1);
  };
  for (const ab of state.render.artboards) {
    const h = document.createElement("div");
    h.className = "ab-row";
    h.dataset.ref = ab.id;
    h.innerHTML = `<span></span><small>${ab.size[0]} × ${ab.size[1]}</small>`;
    h.firstElementChild!.textContent = ab.id;
    rows.push(h);
    for (const id of [...(facts[ab.id]?.contains ?? [])].reverse()) row(id, 0);
  }
  layerList.replaceChildren(...rows);
}

layerList.addEventListener("click", (e) => {
  const r = (e.target as HTMLElement).closest<HTMLElement>("[data-ref]");
  if (!r) return;
  select(r.dataset.ref!, (e as MouseEvent).shiftKey);
  // on a phone the layers panel is a drawer over the canvas: picking a layer closes it
  if (narrow.matches && !(e.target as HTMLElement).closest(".eye")) toggleLayers();
});

// ---------- selection ----------

function select(ref: string | null, add = false) {
  if (!ref) selection = add ? selection : [];
  else if (add) selection = selection.includes(ref) ? selection.filter((s) => s !== ref) : [...selection, ref];
  else selection = [ref];
  update();
}

function update() {
  const hash = selection.length ? `#${selection.join(",")}` : "";
  if (location.hash !== hash) history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
  drawOverlay();
  for (const r of layerList.querySelectorAll<HTMLElement>(".row")) r.classList.toggle("selected", selection.some((s) => parseRef(s)?.id === r.dataset.ref));
  drawInspector();
}

const fmt = (v: number) => String(Math.round(v * 10) / 10);

function drawInspector() {
  if (!state || selection.length !== 1) {
    inspector.hidden = true;
    return;
  }
  const ref = selection[0], r = parseRef(ref)!, f = state.render.facts[r.id];
  if (!f) { inspector.hidden = true; return; }
  const items: [string, string][] = [];
  const b = r.instance ? f.instances?.[r.instance - 1]?.bounds : r.part === "glyph" ? glyphAt(f.glyphs, r.index!)?.bounds : r.part ? null : f.bounds;
  items.push(["type", r.part ?? (r.instance ? "repeat instance" : f.type)]);
  if (r.part === "glyph") {
    const g = glyphAt(f.glyphs, r.index!);
    if (g) items.push(["glyph", `“${g.chars}” · ${g.n}${[...g.chars].length > 1 ? `–${g.n + [...g.chars].length - 1}` : ""}`], ["font", f.text?.font ?? ""]);
  }
  if (r.part === "anchor") {
    const a = f.anchors?.[r.index! - 1];
    if (a) {
      items.push(["point", `${fmt(a.at[0])}, ${fmt(a.at[1])}`]);
      if (a.in) items.push(["in", `${fmt(a.in[0])}, ${fmt(a.in[1])}`]);
      if (a.out) items.push(["out", `${fmt(a.out[0])}, ${fmt(a.out[1])}`]);
      items.push(["of", `${r.index} of ${f.anchors!.length}`]);
    }
  }
  if (b) items.push(["x, y", `${fmt(b.x)}, ${fmt(b.y)}`], ["w × h", `${fmt(b.w)} × ${fmt(b.h)}`]);
  if (!r.part && f.text) items.push(["font", f.text.font], ["lines", f.text.lines.map((l) => l.text).join(" ⏎ ")]);
  if (!r.part && f.anchors) items.push(["anchors", String(f.anchors.length)]);
  if (f.symbol && !r.part) items.push(["symbol", f.symbol]);
  if (f.image && !r.part) items.push(["image", `${f.image.src.slice(0, 8)}… · ${f.image.missing ? "not uploaded" : f.image.fit}`]);
  if (r.id.includes("/") && !f.symbol) items.push(["symbol layer", "edit the symbol to change every use"]);
  if (f.in) items.push(["in", f.in]);
  if (f.contains && !r.part) items.push(["contains", f.contains.join(", ")]);
  inspector.replaceChildren();
  const h = document.createElement("h3");
  h.textContent = `#${ref}`;
  const dl = document.createElement("dl");
  for (const [k, v] of items) {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = k;
    dd.textContent = v;
    dl.append(dt, dd);
  }
  inspector.append(h, dl);
  inspector.hidden = false;
}

/** data-refs from the clicked element up to (not including) its artboard. */
function chainAt(target: Element): { artboard: string; chain: string[] } | null {
  const abEl = target.closest<HTMLElement>(".artboard");
  if (!abEl) return null;
  const chain: string[] = [];
  for (let e: Element | null = target; e && e !== abEl; e = e.parentElement) {
    const ref = e.getAttribute("data-ref");
    if (ref && ref !== abEl.dataset.artboard) chain.push(ref);
  }
  return { artboard: abEl.dataset.artboard!, chain };
}

/** What a click picks: the top-level layer, or one level deeper when `deeper` and the current selection is on the path. */
function pick(target: Element, deeper: boolean): string | null {
  const hit = chainAt(target);
  if (!hit) return null;
  const { chain } = hit;
  if (!chain.length) return hit.artboard;
  const cur = selection.length === 1 ? chain.indexOf(selection[0]) : -1;
  if (deeper) return cur > 0 ? chain[cur - 1] : cur === 0 ? chain[0] : chain[chain.length - 2] ?? chain[0];
  return cur >= 0 ? chain[cur] : chain[chain.length - 1];
}

// ---------- pointer ----------

let drag: { x: number; y: number; vx: number; vy: number; moved: boolean } | null = null;
let space = false;
// touch: two pointers pinch-zoom and pan; a quick second tap goes one level deeper
const touches = new Map<number, { x: number; y: number }>();
let pinch: { d: number; mx: number; my: number } | null = null;
let gesture = false;
let lastTap = { t: 0, x: 0, y: 0 };
let lastPointer = "mouse";
const pinchState = () => {
  const [a, b] = [...touches.values()];
  return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
};

stage.addEventListener("pointerdown", (e) => {
  lastPointer = e.pointerType;
  if (e.pointerType !== "mouse") {
    if (e.isPrimary) {
      // a new touch sequence: forget pointers whose up never arrived
      touches.clear();
      pinch = null;
      gesture = false;
    }
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) {
      drag = null;
      gesture = true;
      pinch = pinchState();
      stage.setPointerCapture(e.pointerId);
      return;
    }
    if (touches.size > 2) return;
  }
  const t = e.target as Element;
  if (t instanceof SVGElement && t.classList.contains("anchor")) {
    select(t.dataset.ref!, e.shiftKey);
    e.preventDefault();
    return;
  }
  if (e.button === 1 || space || e.button === 0) {
    drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
    stage.setPointerCapture(e.pointerId);
  }
});
stage.addEventListener("pointermove", (e) => {
  if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && touches.size === 2) {
    const next = pinchState();
    const rect = stage.getBoundingClientRect();
    view.x += next.mx - pinch.mx;
    view.y += next.my - pinch.my;
    zoomAt(next.d / pinch.d, next.mx - rect.left, next.my - rect.top);
    pinch = next;
    return;
  }
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4 && !space) return;
    drag.moved = true;
    stage.classList.add("panning");
    view.x = drag.vx + dx;
    view.y = drag.vy + dy;
    applyView();
    return;
  }
  const t = document.elementFromPoint(e.clientX, e.clientY);
  const next = t && stage.contains(t) ? pick(t, false) : null;
  if (next !== hover) {
    hover = next;
    drawOverlay();
  }
});
function endTouch(e: PointerEvent) {
  touches.delete(e.pointerId);
  if (touches.size < 2) pinch = null;
  if (!gesture) return false;
  if (!touches.size) gesture = false;
  drag = null;
  stage.classList.remove("panning");
  return true;
}
stage.addEventListener("pointercancel", (e) => {
  endTouch(e);
  drag = null;
  stage.classList.remove("panning");
});
stage.addEventListener("pointerup", (e) => {
  if (endTouch(e)) return;
  const d = drag;
  drag = null;
  stage.classList.remove("panning");
  if (d?.moved) return;
  if ((e.target as Element).classList?.contains("anchor")) return;
  const t = document.elementFromPoint(e.clientX, e.clientY);
  if (!t) return;
  if (clickHooks.some((h) => h(e, t))) return;
  let deeper = e.altKey;
  if (e.pointerType !== "mouse") {
    const now = e.timeStamp;
    deeper = now - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24;
    lastTap = deeper ? { t: 0, x: 0, y: 0 } : { t: now, x: e.clientX, y: e.clientY };
  }
  const ref = pick(t, deeper);
  if (ref || !e.shiftKey) select(ref, e.shiftKey);
});
stage.addEventListener("dblclick", (e) => {
  if (lastPointer !== "mouse") return; // touch double-taps are handled in pointerup
  const t = document.elementFromPoint(e.clientX, e.clientY);
  const ref = t && pick(t, true);
  if (ref) select(ref);
});
stage.addEventListener("pointerleave", () => {
  hover = null;
  drawOverlay();
});
stage.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const rect = stage.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX - rect.left, e.clientY - rect.top);
    else {
      view.x -= e.deltaX;
      view.y -= e.deltaY;
      applyView();
    }
  },
  { passive: false },
);
world.addEventListener("click", (e) => {
  const label = (e.target as HTMLElement).closest<HTMLElement>(".artboard-label");
  if (label) select(label.dataset.ref!, e.shiftKey);
});

// ---------- hide in view ----------

function applyHidden(id: string) {
  for (const e of world.querySelectorAll(`[data-ref="${CSS.escape(id)}"]`)) e.classList.toggle("hidden-in-view", hiddenInView.has(id));
}
function toggleHidden(ids: string[]) {
  for (const id of ids) {
    if (hiddenInView.has(id)) hiddenInView.delete(id);
    else hiddenInView.add(id);
    applyHidden(id);
  }
  drawLayers();
}

// ---------- links, export, toast ----------

function linkFor(refs: string[]) {
  return `${location.origin}/d/${docId}${state ? `?v=${state.version}` : ""}${refs.length ? `#${refs.join(",")}` : ""}`;
}

let toastTimer = 0;
function toast(msg: string, ms = 2200) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toastEl.hidden = true), ms);
}

async function copyLink() {
  const link = linkFor(selection);
  try {
    await navigator.clipboard.writeText(link);
    toast(`Copied ${selection.length ? selection.map((s) => `#${s}`).join(", ") : "doc link"}`);
  } catch {
    prompt("Copy this link", link);
  }
}

function currentArtboard(): string | undefined {
  const first = selection[0] && parseRef(selection[0]);
  return (first && state?.render.facts[first.id]?.artboard) || state?.render.artboards[0]?.id;
}

function toggleExport() {
  const menu = $("exportMenu");
  const ab = currentArtboard();
  if (!menu.hidden || !ab || !state) {
    menu.hidden = true;
    return;
  }
  const base = `/api/docs/${docId}/artboards/${ab}`;
  $<HTMLAnchorElement>("exportSvg").href = `${base}.svg?download&v=${state.version}`;
  $<HTMLAnchorElement>("exportSvg").textContent = `${ab}.svg`;
  $<HTMLAnchorElement>("exportPng").href = `${base}.png?download&scale=2&v=${state.version}`;
  $<HTMLAnchorElement>("exportPng").textContent = `${ab}.png @2x`;
  $<HTMLAnchorElement>("exportPdf").href = `${base}.pdf?download&v=${state.version}`;
  $<HTMLAnchorElement>("exportPdf").textContent = `${ab}.pdf`;
  $<HTMLAnchorElement>("exportPdfAll").href = `/api/docs/${docId}/artboards.pdf?download&v=${state.version}`;
  $<HTMLAnchorElement>("exportPdfAll").hidden = state.render.artboards.length < 2;
  const r = $("exportBtn").getBoundingClientRect();
  menu.style.left = `${Math.min(r.left, innerWidth - 220)}px`;
  menu.hidden = false;
}

function toggleLayers() {
  const hidden = !$("layers").hidden;
  $("layers").hidden = hidden;
  document.body.classList.toggle("no-layers", hidden);
  $("layersBtn").setAttribute("aria-pressed", String(!hidden));
  drawOverlay();
}

// phones and small tablets start with the canvas, not the layers panel
if (narrow.matches || (coarse.matches && innerWidth < 1024)) toggleLayers();

$("copyBtn").addEventListener("click", copyLink);
$("copyBtn").querySelector("kbd")!.textContent = `${MOD}C`;
$("fitBtn").addEventListener("click", () => fit());
$("exportBtn").addEventListener("click", toggleExport);
$("layersBtn").addEventListener("click", toggleLayers);
document.addEventListener("click", (e) => {
  if (!(e.target as HTMLElement).closest("#exportMenu, #exportBtn")) $("exportMenu").hidden = true;
});

const nameInput = $<HTMLInputElement>("docName");
nameInput.addEventListener("change", () => {
  const name = nameInput.value.trim();
  if (name && name !== state?.name) fetch(`/api/docs/${docId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
});
nameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === "Escape") nameInput.blur();
});

/** Top-level layers in panel order (topmost first), artboard by artboard. */
function topLayers(): string[] {
  if (!state) return [];
  const facts = state.render.facts;
  return state.render.artboards.flatMap((ab) => [...(facts[ab.id]?.contains ?? [])].reverse());
}

/** Tab / Shift+Tab: the next or previous top-level layer, revealed if it's off screen. */
function stepLayer(dir: 1 | -1) {
  const ids = topLayers();
  if (!ids.length) return;
  const cur = selection[0] ? ids.indexOf(parseRef(selection[0])!.id) : -1;
  const id = ids[cur < 0 ? (dir > 0 ? 0 : ids.length - 1) : (cur + dir + ids.length) % ids.length];
  select(id);
  const b = refBox(id);
  if (!b) return;
  const s = toScreen(b), r = stage.getBoundingClientRect();
  if (s.x < 0 || s.y < 0 || s.x + s.w > r.width || s.y + s.h > r.height) fit(pad(b, Math.max(b.w, b.h) * 0.6 + 60));
}

/** Text highlighted on the page (notes, a comment): Cmd+C should copy that, as usual. */
const hasTextSelection = () => getSelection()?.isCollapsed === false;

document.addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === "KeyC" && !hasTextSelection()) {
    e.preventDefault();
    copyLink();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === "Space") {
    space = true;
    stage.classList.add("space");
    e.preventDefault();
    return;
  }
  const rect = stage.getBoundingClientRect();
  const shift = e.shiftKey;
  if (e.key === "Escape") {
    if (!keyHooks.some((h) => h(e))) select(null);
    $("exportMenu").hidden = true;
    return;
  }
  // collaboration keys first (compare takes every key while it's open)
  if (keyHooks.some((h) => h(e))) return void e.preventDefault();
  // Tab steps layers from the canvas; on a button or row it moves focus as usual
  if (e.key === "Tab" && !(e.target as HTMLElement).closest("button, a, [tabindex]:not(#stage)")) stepLayer(shift ? -1 : 1);
  else if (e.key === "+" || e.key === "=") zoomAt(1.25, rect.width / 2, rect.height / 2);
  else if (e.key === "-" || e.key === "_") zoomAt(0.8, rect.width / 2, rect.height / 2);
  else if (shift && e.code === "Digit1") fit();
  else if (shift && e.code === "Digit0") zoomAt(1 / view.z, rect.width / 2, rect.height / 2);
  else if (shift && e.code === "KeyH") {
    if (selection.length) toggleHidden([...new Set(selection.map((s) => parseRef(s)!.id))]);
  } else if (shift) return;
  else if (e.code === "KeyF") fit(selection.length ? pad(union(selection.map(refBox))!, 40) : null);
  else if (e.code === "KeyL") toggleLayers();
  else if (e.code === "KeyE") toggleExport();
  else if (e.code === "KeyI") $<HTMLInputElement>("imageFile").click();
  else return;
  e.preventDefault();
});
document.addEventListener("keyup", (e) => {
  if (e.code === "Space") {
    space = false;
    stage.classList.remove("space");
  }
});
addEventListener("resize", () => drawOverlay());
addEventListener("hashchange", () => {
  selection = location.hash.slice(1).split(",").map((s) => decodeURIComponent(s).trim()).filter((s) => parseRef(s));
  update();
});

// ---------- image upload ----------

/** Uploads an image to the doc; the agent places it with the src (copied). */
async function uploadImage(file: File) {
  if (!/^image\/(png|jpeg)$/.test(file.type)) return toast("Images must be PNG or JPEG");
  toast(`Uploading ${file.name}…`);
  const res = await fetch(`/api/docs/${docId}/assets`, { method: "POST", headers: { "Content-Type": file.type }, body: file });
  const out = (await res.json().catch(() => ({}))) as { src?: string; width?: number; height?: number; error?: string };
  if (!res.ok || !out.src) return toast(out.error ?? `Upload failed (${res.status})`);
  const note = `image src ${out.src} (${out.width}×${out.height})`;
  toast(`Uploaded: ${note}. Ask your agent to place it.`, 8000);
  // copying is a convenience: after a drop the page may not be allowed to write the clipboard
  navigator.clipboard?.writeText(out.src).then(() => toast(`Uploaded: ${note}, copied. Ask your agent to place it.`, 8000), () => {});
}
$<HTMLInputElement>("imageFile").addEventListener("change", (e) => {
  const input = e.target as HTMLInputElement;
  if (input.files?.[0]) uploadImage(input.files[0]);
  input.value = "";
});
stage.addEventListener("dragover", (e) => {
  if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
});
stage.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files[0];
  if (!file) return;
  e.preventDefault();
  uploadImage(file);
});

// ---------- working banner ----------

function drawWorking() {
  const on = state?.status === "working";
  $("working").hidden = !on;
  if (on) $("workingText").textContent = `Agent is working: ${state!.task ?? ""}`;
  drawLayers();
}

// ---------- live ----------

let ws: WebSocket | null = null;
let retry = 500;
let reloading: Promise<void> | null = null;

function connect() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/docs/${docId}/ws`);
  ws.onopen = () => {
    retry = 500;
    $("liveDot").classList.add("live");
    $("liveDot").title = "Live";
  };
  ws.onclose = () => {
    $("liveDot").classList.remove("live");
    $("liveDot").title = "Reconnecting…";
    setTimeout(connect, (retry = Math.min(retry * 2, 10000)));
  };
  ws.onmessage = (m) => {
    if (m.data === "pong") return;
    const msg = JSON.parse(m.data) as ServerMessage;
    emit("message", msg);
    if (msg.type === "doc" && pinned != null && state) {
      state.latest = msg.version;
      $("version").textContent = `v${state.version} of ${state.latest}`;
      emit("doc");
    } else if (msg.type === "doc") {
      reloading ??= load().finally(() => (reloading = null));
      if (msg.version) toast(`Updated to v${msg.version}`);
      emit("doc");
    } else if (msg.type === "claim" && state) {
      state.status = msg.status;
      state.task = msg.task;
      state.scope = msg.scope;
      drawWorking();
      drawOverlay();
    } else if (msg.type === "name" && state) {
      state.name = msg.name;
      draw();
    }
  };
}
setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 25000);

// ---------- host for the collaboration modules ----------

function showVersion(v: number | null) {
  const url = new URL(location.href);
  if (v == null || v === state?.latest) {
    pinned = null;
    url.searchParams.delete("pin");
    url.searchParams.delete("v");
  } else {
    pinned = v;
    url.searchParams.set("v", String(v));
    url.searchParams.set("pin", "");
  }
  history.replaceState(null, "", url.toString().replace(/pin=(&|$|#)/, "pin$1"));
  reloading ??= load().finally(() => (reloading = null));
}

let rightInset = 0;
const host: ViewerHost = {
  docId,
  stage,
  shownVersion: () => state?.version ?? 0,
  latest: () => state?.latest ?? 0,
  pinned: () => pinned,
  showVersion,
  artboards: () => state?.render.artboards.map((a) => ({ id: a.id, size: a.size })) ?? [],
  has: (id) => !!state?.render.facts[id],
  refBox,
  toScreen,
  toWorld: (cx, cy) => {
    const r = stage.getBoundingClientRect();
    return [(cx - r.left - view.x) / view.z, (cy - r.top - view.y) / view.z];
  },
  artboardAt: (p) => {
    for (const a of state?.render.artboards ?? []) {
      const o = origins.get(a.id);
      if (o && p[0] >= o[0] && p[0] <= o[0] + a.size[0] && p[1] >= o[1] && p[1] <= o[1] + a.size[1]) return { id: a.id, origin: o, size: a.size };
    }
    return null;
  },
  pick: (t) => pick(t, false),
  selection: () => selection,
  select: (refs) => {
    selection = refs.filter((s) => parseRef(s));
    update();
  },
  focus: (refs) => {
    const b = union(refs.map(refBox));
    if (b) fit(pad(b, Math.max(b.w, b.h) * 0.6 + 60));
  },
  currentArtboard,
  toast,
  setRightInset: (px) => {
    if (px === rightInset) return;
    rightInset = px;
    stage.style.right = `${px}px`;
    drawOverlay();
  },
  on: (event, fn) => bus.addEventListener(event, (e) => fn((e as CustomEvent).detail)),
  onKey: (fn) => keyHooks.push(fn),
  onCanvasClick: (fn) => clickHooks.push(fn),
};
initCollab(host);

$("mcpUrl").textContent = `${location.origin}/mcp`;
selection = location.hash.slice(1).split(",").map((s) => decodeURIComponent(s).trim()).filter((s) => parseRef(s));
load().then(connect);
