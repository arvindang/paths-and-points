// Notes: one markdown doc per artboard, in the right side panel, that people and agents both edit.
// Ported from Infinite CAD and Divs & Spans (web/notes.ts). Saves carry the version they started from, so two
// editors can't silently overwrite each other. Ref links ([text](#title.glyph:3), #a,b, /d/<id>#refs) select on the canvas.
import type { ArtboardNotes } from "../src/collab.ts";
import { $, MOD, type SidePanels, type ViewerHost, ago, commenter, escapeHtml } from "./host";
import { renderMarkdown } from "./markdown";

export function initNotes(host: ViewerHost, panels: SidePanels) {
  const panel = $("notesPanel"), btn = $("notesBtn");
  const pickAb = panel.querySelector<HTMLSelectElement>("select")!;
  const view = panel.querySelector<HTMLElement>(".md")!;
  const form = panel.querySelector<HTMLFormElement>("form")!;
  const input = form.querySelector<HTMLTextAreaElement>("textarea")!;
  const by = panel.querySelector<HTMLElement>(".by")!;
  const banner = panel.querySelector<HTMLElement>(".banner")!;
  const editBtn = panel.querySelector<HTMLButtonElement>("[data-act=edit]")!;
  form.querySelector("button[type=submit] kbd")!.textContent = `${MOD}↵`;

  const notes = new Map<string, ArtboardNotes>();
  let loaded = false;
  let on = false;
  /** The artboard shown; follows the selection unless picked. */
  let artboard: string | undefined;
  let picked = false;
  /** While editing: which artboard, the version the draft started from, and whether someone saved since. */
  let editing: { artboard: string; base: number; stale: ArtboardNotes | null } | null = null;
  let saving = false;

  const api = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(`/api/docs/${host.docId}/notes${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
    return data;
  };
  const cur = () => (artboard ? notes.get(artboard) : undefined);

  function render() {
    btn.setAttribute("aria-pressed", String(on));
    btn.classList.toggle("has", [...notes.values()].some((n) => n.body));
    if (!on) return;
    const abs = host.artboards();
    if (!picked || !abs.some((a) => a.id === artboard)) artboard = editing?.artboard ?? host.currentArtboard();
    pickAb.innerHTML = abs.map((a) => `<option value="${escapeHtml(a.id)}"${a.id === artboard ? " selected" : ""}>${escapeHtml(a.id)}${notes.get(a.id)?.body ? " ·" : ""}</option>`).join("");
    pickAb.disabled = !!editing || abs.length < 2;
    const n = cur();
    form.hidden = !editing;
    view.hidden = !!editing;
    editBtn.hidden = !!editing || !artboard || host.pinned() != null;
    editBtn.querySelector(".label")!.textContent = n?.body ? "Edit" : "Write";
    if (!artboard) {
      view.innerHTML = `<p class="empty-note">No artboards yet.</p>`;
      by.textContent = "";
    } else if (!loaded) {
      view.innerHTML = `<p class="empty-note">Loading…</p>`;
    } else {
      view.innerHTML = n?.body
        ? renderMarkdown(n.body)
        : `<p class="empty-note">No notes on ${escapeHtml(artboard)} yet. The brief, constraints, decisions, open questions. Your agent reads and writes these too.</p>`;
      wireLinks();
      by.textContent = n?.version
        ? `v${n.version} · ${n.updatedByKind === "agent" ? "✦ " : ""}${n.updatedBy || "someone"}${n.updatedAt ? ` · ${ago(n.updatedAt, true)}` : ""}`
        : "";
    }
    const stale = editing?.stale;
    banner.hidden = !stale;
    if (stale) {
      banner.innerHTML = `${stale.updatedByKind === "agent" ? "✦ " : ""}${escapeHtml(stale.updatedBy || "Someone")} just saved these notes. <button type="button" class="btn sm" data-act="theirs">Use theirs</button> <button type="button" class="btn sm" data-act="mine">Keep mine</button>`;
    }
  }

  /** #a,b or a link to this doc (/d/<id>[?…][#a,b]) to its refs; null for anything else. */
  function refsOf(href: string): string[] | null {
    let frag: string;
    if (href.startsWith("#")) frag = href.slice(1);
    else {
      try {
        const u = new URL(href, location.href);
        if (u.origin !== location.origin || u.pathname.replace(/\/$/, "") !== `/d/${host.docId}`) return null;
        frag = u.hash.slice(1);
      } catch {
        return null;
      }
    }
    try {
      frag = decodeURIComponent(frag);
    } catch {}
    return frag.split(",").map((s) => s.trim()).filter(Boolean);
  }
  function wireLinks() {
    for (const a of view.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      const refs = refsOf(a.getAttribute("href")!);
      if (!refs) {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        continue;
      }
      a.classList.add("ref");
      a.dataset.refs = refs.join(",");
      const missing = refs.filter((r) => !host.refBox(r));
      if (missing.length) a.classList.add("gone"), (a.title = `Not in this version: ${missing.join(", ")}`);
      else a.title = refs.join(", ");
    }
  }
  view.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a.ref");
    if (!a) return;
    e.preventDefault();
    const refs = a.dataset.refs ? a.dataset.refs.split(",") : [];
    host.select(refs);
    if (refs.length) host.focus(refs);
  });

  function edit() {
    if (!artboard || host.pinned() != null) return;
    const n = cur();
    editing = { artboard, base: n?.version ?? 0, stale: null };
    input.value = n?.body ?? "";
    render();
    input.focus();
  }
  function stopEditing() {
    editing = null;
    render();
  }
  async function save() {
    if (!editing || saving) return;
    saving = true;
    const e = editing;
    try {
      const n = (await api(`/${encodeURIComponent(e.artboard)}`, "PUT", { body: input.value, baseVersion: e.stale ? e.stale.version : e.base, by: commenter().name })) as ArtboardNotes;
      notes.set(n.artboard, n);
      editing = null;
      host.toast(`Saved notes on ${n.artboard}`);
    } catch (err) {
      if ((err as { status?: number }).status === 409) {
        const fresh = (await api(`/${encodeURIComponent(e.artboard)}`).catch(() => null)) as ArtboardNotes | null;
        if (fresh) notes.set(fresh.artboard, fresh), (e.stale = fresh);
        host.toast("Someone saved these notes while you were editing");
      } else host.toast((err as Error).message);
    } finally {
      saving = false;
      render();
    }
  }

  editBtn.addEventListener("click", edit);
  pickAb.addEventListener("change", () => {
    artboard = pickAb.value;
    picked = true;
    render();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    save();
  });
  form.querySelector("[data-act=cancel]")!.addEventListener("click", stopEditing);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (input.value === (cur()?.body ?? "") || confirm("Discard your changes to the notes?")) stopEditing();
    }
  });
  banner.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (!editing?.stale) return;
    if (act === "theirs") {
      input.value = editing.stale.body;
      editing = { artboard: editing.artboard, base: editing.stale.version, stale: null };
    } else if (act === "mine") {
      editing = { artboard: editing.artboard, base: editing.stale.version, stale: null };
    }
    render();
  });

  async function load() {
    try {
      const r = (await api("")) as { notes: ArtboardNotes[] };
      for (const n of r.notes) notes.set(n.artboard, n);
      loaded = true;
      render();
    } catch {}
  }
  function toggle(open = !on) {
    on = open;
    if (on) {
      panels.show("notes", panel, () => toggle(false));
      if (!loaded) load();
    } else {
      if (editing && input.value !== (cur()?.body ?? "") && !confirm("Discard your changes to the notes?")) return (on = true), void 0;
      editing = null;
      panels.hide("notes", panel);
    }
    render();
  }

  btn.addEventListener("click", () => toggle());
  host.on("message", (m) => {
    const msg = m as { type: string; notes?: ArtboardNotes };
    if (msg.type !== "notes" || !msg.notes) return;
    const n = msg.notes;
    const mine = editing && editing.artboard === n.artboard && n.version > editing.base;
    notes.set(n.artboard, n);
    if (mine) editing!.stale = n;
    render();
  });
  // the shown artboard follows the selection, and artboard renames re-key notes on the server
  host.on("view", () => on && !editing && !picked && artboard !== host.currentArtboard() && render());
  host.on("doc", () => (loaded ? load() : undefined));
  host.on("draw", () => on && render());
  host.onKey((e) => {
    if (e.code === "KeyN" && !e.shiftKey) return toggle(), true;
    if (e.key === "Escape" && on && !host.selection().length) return toggle(false), true;
    return false;
  });
  load();
}
