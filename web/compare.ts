// Compare two versions of an artboard: side by side, or onion skin (the newer one over the older at an
// adjustable opacity). Layers the diff says were added, changed or removed are outlined from each render's facts.
// Renders come from the SVG export as <img>s, so two versions' gradient and clip ids can't collide.
import type { VersionDiff } from "../src/collab.ts";
import { $, type Box, type ViewerHost, escapeHtml } from "./host";

interface Shown { version: number; latest: number; render: { artboards: { id: string; size: [number, number] }[]; facts: Record<string, { artboard: string; bounds: Box | null }> } }

export function initCompare(host: ViewerHost) {
  const root = $("compare");
  const title = root.querySelector<HTMLElement>(".cmp-title")!;
  const pickAb = root.querySelector<HTMLSelectElement>("select")!;
  const modeBtn = root.querySelector<HTMLButtonElement>("[data-act=mode]")!;
  const slider = root.querySelector<HTMLInputElement>("input[type=range]")!;
  const panes = root.querySelector<HTMLElement>(".cmp-panes")!;
  const summary = root.querySelector<HTMLElement>(".cmp-summary")!;

  let open = false;
  let mode: "side" | "onion" = "side";
  let a: Shown | null = null, b: Shown | null = null, d: VersionDiff | null = null;
  let artboard = "";

  const get = (v: number) => fetch(`/api/docs/${host.docId}?v=${v}`).then((r) => r.json() as Promise<Shown>);
  const img = (v: number, ab: string) => `/api/docs/${host.docId}/artboards/${encodeURIComponent(ab)}.svg?v=${v}`;

  /** Outline boxes for `ids` that are drawn on the artboard in this render, as % of the artboard. */
  function boxes(s: Shown, ids: string[], cls: string, size: [number, number]) {
    return ids
      .map((id) => {
        const f = s.render.facts[id];
        if (!f || f.artboard !== artboard || !f.bounds || f.artboard === id) return "";
        const bx = f.bounds;
        return `<div class="cmp-box ${cls}" style="left:${(bx.x / size[0]) * 100}%;top:${(bx.y / size[1]) * 100}%;width:${(bx.w / size[0]) * 100}%;height:${(bx.h / size[1]) * 100}%" title="${escapeHtml(`${id} · ${cls}`)}"></div>`;
      })
      .join("");
  }

  function sizeOf(s: Shown) {
    return s.render.artboards.find((x) => x.id === artboard)?.size ?? null;
  }

  function art(s: Shown, ids: { cls: string; list: string[] }[], extra = "") {
    const size = sizeOf(s);
    if (!size) return `<div class="cmp-missing">Not in v${s.version}</div>`;
    return `<div class="cmp-art" data-w="${size[0]}" data-h="${size[1]}"><img src="${img(s.version, artboard)}" alt="${escapeHtml(artboard)} at v${s.version}" draggable="false">${extra}${ids.map((x) => boxes(s, x.list, x.cls, size)).join("")}</div>`;
  }

  function render() {
    if (!a || !b || !d) return;
    title.textContent = `v${a.version} → v${b.version}${b.version === b.latest ? " (latest)" : ""}`;
    const abs = [...new Set([...a.render.artboards.map((x) => x.id), ...b.render.artboards.map((x) => x.id)])];
    if (!abs.includes(artboard)) artboard = (host.currentArtboard() && abs.includes(host.currentArtboard()!) ? host.currentArtboard() : abs[0]) ?? "";
    pickAb.innerHTML = abs.map((id) => `<option${id === artboard ? " selected" : ""}>${escapeHtml(id)}</option>`).join("");
    pickAb.disabled = abs.length < 2;
    modeBtn.innerHTML = `${mode === "side" ? "Onion skin" : "Side by side"} <kbd>O</kbd>`;
    slider.hidden = mode !== "onion";
    const on = (s: Shown, ids: string[]) => ids.filter((id) => s.render.facts[id]?.artboard === artboard);
    const n = { added: on(b, d.added).length, changed: on(b, d.changed).length || on(a, d.changed).length, removed: on(a, d.removed).length };
    summary.innerHTML = `<span class="lg added">${n.added} added</span><span class="lg changed">${n.changed} changed</span><span class="lg removed">${n.removed} removed</span>`;
    if (mode === "side") {
      panes.className = "cmp-panes sbs";
      panes.innerHTML = `<div class="cmp-pane"><div class="cmp-label">v${a.version}</div>${art(a, [{ cls: "changed", list: d.changed }, { cls: "removed", list: d.removed }])}</div>
        <div class="cmp-pane"><div class="cmp-label">v${b.version}</div>${art(b, [{ cls: "changed", list: d.changed }, { cls: "added", list: d.added }])}</div>`;
    } else {
      panes.className = "cmp-panes onion";
      const size = sizeOf(b) ?? sizeOf(a);
      const both = !!sizeOf(a) && !!sizeOf(b);
      const top = both ? `<img class="cmp-top" src="${img(b.version, artboard)}" alt="" draggable="false" style="opacity:${Number(slider.value) / 100}">` : "";
      panes.innerHTML = `<div class="cmp-pane"><div class="cmp-label">v${a.version} under v${b.version}</div>${
        art(sizeOf(a) ? a : b, [{ cls: "removed", list: d.removed }, { cls: "changed", list: d.changed }], top)
      }</div>`;
      // added boxes come from the newer render
      const artEl = panes.querySelector(".cmp-art");
      if (artEl && size) artEl.insertAdjacentHTML("beforeend", boxes(b, d.added, "added", size));
    }
    fitArt();
  }

  /** Each artboard as large as its pane allows, keeping its aspect. */
  function fitArt() {
    for (const el of panes.querySelectorAll<HTMLElement>(".cmp-art")) {
      const pane = el.parentElement!;
      const w = Number(el.dataset.w), h = Number(el.dataset.h);
      const pw = pane.clientWidth - 32, ph = pane.clientHeight - 56;
      const k = Math.max(0.01, Math.min(pw / w, ph / h));
      el.style.width = `${w * k}px`;
      el.style.height = `${h * k}px`;
    }
  }

  async function show(from: number, to: number) {
    open = true;
    root.hidden = false;
    document.body.classList.add("comparing");
    panes.innerHTML = `<p class="empty-note">Loading v${from} and v${to}…</p>`;
    try {
      [a, b, d] = await Promise.all([get(from), get(to), fetch(`/api/docs/${host.docId}/diff?from=${from}&to=${to}`).then((r) => r.json() as Promise<VersionDiff>)]);
      render();
    } catch {
      panes.innerHTML = `<p class="empty-note">Couldn't load those versions.</p>`;
    }
  }
  function close() {
    open = false;
    root.hidden = true;
    document.body.classList.remove("comparing");
  }
  function toggleMode() {
    mode = mode === "side" ? "onion" : "side";
    render();
  }

  modeBtn.addEventListener("click", toggleMode);
  root.querySelector("[data-act=close]")!.addEventListener("click", close);
  pickAb.addEventListener("change", () => {
    artboard = pickAb.value;
    render();
  });
  slider.addEventListener("input", () => {
    const top = panes.querySelector<HTMLElement>(".cmp-top");
    if (top) top.style.opacity = String(Number(slider.value) / 100);
  });
  addEventListener("resize", () => open && fitArt());

  return {
    open: show,
    isOpen: () => open,
    /** Every key while open: O mode, Esc or D close, ←/→ the slider. */
    key(e: KeyboardEvent): boolean {
      if (e.key === "Escape" || e.key === "d" || e.key === "D") return close(), true;
      if (e.key === "o" || e.key === "O") return toggleMode(), true;
      if (mode === "onion" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        slider.value = String(Number(slider.value) + (e.key === "ArrowLeft" ? -10 : 10));
        slider.dispatchEvent(new Event("input"));
        return true;
      }
      return true;
    },
  };
}
