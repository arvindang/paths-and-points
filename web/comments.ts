// Comments: threads pinned to artboards, layers, repeat instances, anchors and glyphs. Built on ViewerHost.
// Pins sit on the ref's current bounds (they follow renames; the server says where each thread points now).
// M enters comment mode: a click drafts a thread on what's under it (or on the selected glyph/anchor/instance
// it falls inside); a click on an empty part of an artboard pins it there. Ported from Infinite CAD's web/comments.ts.
import type { Thread, ThreadComment } from "../src/collab.ts";
import { $, MOD, type SidePanels, type ViewerHost, ago, authorColor, commenter, escapeHtml, renameCommenter } from "./host";

interface Draft { ref: string; rel: [number, number] | null; version: number }
type Active = { id: string } | { draft: Draft } | null;

const initials = (c: ThreadComment) => (c.authorKind === "agent" ? "✦" : c.authorName.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase());
const avatar = (c: { authorKind: string; authorId: string; authorName: string }) =>
  `<span class="av${c.authorKind === "agent" ? " agent" : ""}" style="--c:${c.authorKind === "agent" ? "var(--accent)" : authorColor(c.authorId)}">${escapeHtml(initials(c as ThreadComment))}</span>`;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function initComments(host: ViewerHost, panels: SidePanels) {
  const btn = $("commentBtn"), count = $("commentCount"), pinsEl = $("pins"), pop = $("thread"), panel = $("commentsPanel");
  const list = panel.querySelector<HTMLElement>(".list")!;
  const nameInput = panel.querySelector<HTMLInputElement>("input[name=me]")!;
  const resolvedBox = panel.querySelector<HTMLInputElement>("input[name=resolved]")!;
  const onSelBtn = panel.querySelector<HTMLButtonElement>("[data-act=on-selection]")!;

  const threads = new Map<string, Thread>();
  let mode = false;
  let showResolved = false;
  let active: Active = null;
  let wanted = new URLSearchParams(location.search).get("c");
  const pinEls = new Map<string, HTMLButtonElement>();

  const api = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(`/api/docs/${host.docId}/comments${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  };
  const failed = (err: unknown) => host.toast((err as Error).message || "Couldn't save the comment");
  const visible = (t: Thread) => t.comments.length > 0 && (t.status === "open" || showResolved || (active && "id" in active && active.id === t.id));
  /** Where a thread points in the shown render, or null (removed, or not in this version). */
  const keyOf = (t: Thread) => {
    if (t.target.status === "removed" || t.target.status === "unknown") return null;
    const k = t.target.ref ?? t.anchor.ref;
    return host.refBox(k) ? k : host.refBox(t.anchor.ref) ? t.anchor.ref : null;
  };
  const spot = (ref: string, rel: [number, number] | null) => {
    const b = host.refBox(ref);
    if (!b) return null;
    const [rx, ry] = rel ?? [1, 0];
    return host.toScreen({ x: b.x + rx * b.w, y: b.y + ry * b.h, w: 0, h: 0 });
  };
  const linkTo = (t: Thread) => {
    const key = keyOf(t);
    return `${location.origin}/d/${host.docId}?c=${t.id}${key ? `#${key}` : ""}`;
  };
  const setUrlThread = (id: string | null) => {
    const url = new URL(location.href);
    if (id) url.searchParams.set("c", id);
    else url.searchParams.delete("c");
    history.replaceState(null, "", url.toString().replace(/pin=(&|$|#)/, "pin$1"));
  };

  // ---------- pins ----------

  function drawPins() {
    const seen = new Set<string>();
    const place = (id: string, ref: string, rel: [number, number] | null, html: string, cls: string, title: string) => {
      const s = spot(ref, rel);
      if (!s) return;
      seen.add(id);
      let pin = pinEls.get(id);
      if (!pin) {
        pin = document.createElement("button");
        pin.dataset.thread = id;
        pinsEl.append(pin);
        pinEls.set(id, pin);
      }
      pin.className = `pin ${cls}`;
      if (pin.innerHTML !== html) pin.innerHTML = html;
      pin.title = title;
      pin.style.transform = `translate(${s.x.toFixed(1)}px, ${(s.y - 26).toFixed(1)}px)`;
    };
    const cur = active && "id" in active ? active.id : null;
    for (const t of threads.values()) {
      if (!visible(t)) continue;
      const key = keyOf(t);
      if (!key) continue;
      const first = t.comments[0];
      place(t.id, key, t.anchor.rel, `${avatar(first)}${t.comments.length > 1 ? `<i>${t.comments.length}</i>` : ""}`,
        `${t.status}${t.id === cur ? " active" : ""}`, `${first.authorName}: ${first.body.slice(0, 80)}`);
    }
    const d = active && "draft" in active ? active.draft : null;
    if (d) place("draft", d.ref, d.rel, avatar({ authorKind: "person", authorId: commenter().id, authorName: commenter().name }), "draft active", "New comment");
    for (const [id, el] of pinEls) if (!seen.has(id)) el.remove(), pinEls.delete(id);
    placePopover();
  }

  pinsEl.addEventListener("pointerdown", (e) => e.stopPropagation());
  pinsEl.addEventListener("pointerup", (e) => e.stopPropagation());
  pinsEl.addEventListener("click", (e) => {
    const pin = (e.target as HTMLElement).closest<HTMLElement>(".pin");
    if (!pin || pin.dataset.thread === "draft") return;
    open(pin.dataset.thread!);
  });

  // ---------- popover ----------

  function placePopover() {
    if (!active) return;
    if (matchMedia("(max-width: 720px)").matches) {
      pop.style.left = pop.style.top = "";
      return;
    }
    const ref = "draft" in active ? active.draft.ref : keyOf(threads.get(active.id)!) ?? null;
    const rel = "draft" in active ? active.draft.rel : threads.get(active.id)?.anchor.rel ?? null;
    const s = ref ? spot(ref, rel) : null;
    const r = host.stage.getBoundingClientRect();
    const w = pop.offsetWidth || 300, h = pop.offsetHeight || 200;
    const x = s ? r.left + s.x + 18 : r.right - w - 16;
    const y = s ? r.top + s.y - 30 : r.top + 16;
    pop.style.left = `${clamp(x + w > r.right - 8 && s ? r.left + s.x - w - 18 : x, r.left + 8, Math.max(r.left + 8, r.right - w - 8))}px`;
    pop.style.top = `${clamp(y, r.top + 8, Math.max(r.top + 8, r.bottom - h - 40))}px`;
  }

  function renderPopover() {
    pop.hidden = !active;
    if (!active) return;
    const me = commenter();
    let head: string, items = "";
    if ("draft" in active) {
      head = `<span class="chip" data-act="goto" data-ref="${escapeHtml(active.draft.ref)}">#${escapeHtml(active.draft.ref)}</span><span class="grow">New comment</span>`;
    } else {
      const t = threads.get(active.id);
      if (!t) return close();
      const key = keyOf(t);
      const now = t.target.ref && t.target.ref !== t.anchor.ref ? ` → ${t.target.ref}` : "";
      const gone = t.target.status === "removed" ? " (removed)" : t.target.status === "unknown" ? " (detached)" : "";
      head = `<span class="chip${key ? "" : " gone"}" data-act="goto" data-ref="${escapeHtml(key ?? "")}" title="${escapeHtml(t.target.message ?? "")}">#${escapeHtml(t.anchor.ref + now + gone)}</span>
        <span class="grow"></span>
        <button class="btn sm" data-act="${t.status === "open" ? "resolve" : "reopen"}">${t.status === "open" ? "Resolve" : "Reopen"}</button>
        <button class="btn sm" data-act="copy" title="Copy a link to this thread">Link</button>`;
      items = t.comments
        .map((c) => `<div class="item">${avatar(c)}<div><div class="meta"><b>${escapeHtml(c.authorName)}</b> <span>${ago(c.createdAt)}</span>${
          c.authorId === me.id ? ` <button class="link" data-act="delete" data-comment="${c.id}">Delete</button>` : ""
        }</div><div class="body">${escapeHtml(c.body).replace(/\n/g, "<br>")}</div></div></div>`)
        .join("");
      if (t.status === "resolved") items += `<div class="resolved-by">Resolved by ${escapeHtml(t.resolvedBy ?? "someone")} · ${ago(t.resolvedAt ?? 0)}</div>`;
    }
    pop.querySelector(".head")!.innerHTML = `${head}<button class="x" data-act="close" title="Close (Esc)">×</button>`;
    pop.querySelector(".items")!.innerHTML = items;
    const ta = pop.querySelector("textarea")!;
    ta.placeholder = "draft" in active ? "Say what should change…" : "Reply…";
    pop.querySelector("button[type=submit]")!.innerHTML = `${"draft" in active ? "Comment" : "Reply"} <kbd>↵</kbd>`;
    placePopover();
  }

  function open(id: string, focus = false) {
    const t = threads.get(id);
    if (!t) return;
    active = { id };
    setUrlThread(id);
    renderPopover();
    drawPins();
    drawList();
    const key = keyOf(t);
    if (focus && key) host.focus([key]);
  }
  function close() {
    if (!active) return;
    active = null;
    setUrlThread(null);
    pop.hidden = true;
    drawPins();
    drawList();
  }
  function startDraft(ref: string, rel: [number, number] | null) {
    if (host.pinned() != null) return host.toast("Back to the latest version to comment");
    active = { draft: { ref, rel, version: host.shownVersion() } };
    setUrlThread(null);
    renderPopover();
    drawPins();
    pop.querySelector("textarea")!.focus();
  }

  pop.addEventListener("click", async (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (!b || !active) return;
    const t = "id" in active ? threads.get(active.id) : null;
    try {
      switch (b.dataset.act) {
        case "close": return close();
        case "goto": if (b.dataset.ref) host.select([b.dataset.ref]), host.focus([b.dataset.ref]); return;
        case "copy":
          if (t) await navigator.clipboard.writeText(linkTo(t)).then(() => host.toast("Copied a link to the thread"), () => prompt("Copy this link", linkTo(t)));
          return;
        case "resolve": case "reopen":
          if (t) upsert((await api(`/${t.id}`, "PATCH", { status: b.dataset.act === "resolve" ? "resolved" : "open", author: { name: commenter().name } })) as Thread);
          if (b.dataset.act === "resolve" && !showResolved) close();
          return;
        case "delete":
          if (t && confirm("Delete this comment?")) {
            const r = (await api(`/${t.id}/${b.dataset.comment}`, "DELETE", { secret: commenter().secret })) as { thread: Thread | null };
            if (r.thread) upsert(r.thread);
            else remove(t.id);
          }
          return;
      }
    } catch (err) {
      failed(err);
    }
  });

  const form = pop.querySelector("form")!;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const ta = form.querySelector("textarea")!;
    const body = ta.value.trim();
    if (!body || !active) return;
    const me = commenter();
    const author = { id: me.id, name: me.name, secret: me.secret };
    try {
      if ("draft" in active) {
        const d = active.draft;
        const t = (await api("", "POST", { ref: d.ref, rel: d.rel, version: d.version, body, author })) as Thread;
        upsert(t);
        ta.value = "";
        open(t.id);
      } else {
        upsert((await api(`/${active.id}`, "POST", { body, author })) as Thread);
        ta.value = "";
      }
    } catch (err) {
      failed(err);
    }
  });
  form.addEventListener("keydown", (e) => {
    // Enter sends, Shift+Enter is a new line (Cmd+Enter sends too)
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      (e.target as HTMLElement).blur();
      close();
    }
  });

  // ---------- list panel ----------

  function drawList() {
    const open = [...threads.values()].filter((t) => t.status === "open").length;
    count.textContent = open ? String(open) : "";
    btn.setAttribute("aria-pressed", String(mode));
    if (!panels.isOpen("comments")) return;
    const shown = [...threads.values()].filter((t) => t.comments.length && (t.status === "open" || showResolved)).sort((a, b) => b.updatedAt - a.updatedAt);
    const cur = active && "id" in active ? active.id : null;
    list.innerHTML = shown.length
      ? shown
          .map((t) => {
            const first = t.comments[0];
            const key = keyOf(t);
            const where = t.target.status === "removed" ? `${t.anchor.ref} · removed` : t.target.ref && t.target.ref !== t.anchor.ref ? `${t.anchor.ref} → ${t.target.ref}` : t.anchor.ref;
            return `<button class="c-row${t.id === cur ? " on" : ""}${t.status === "resolved" ? " done" : ""}" data-thread="${t.id}">
              ${avatar(first)}<span class="c-main"><span class="c-where${key ? "" : " gone"}">#${escapeHtml(where)}</span>
              <span class="c-text">${escapeHtml(first.body.slice(0, 140))}</span>
              <span class="c-meta">${escapeHtml(first.authorName)} · ${ago(t.updatedAt)}${t.comments.length > 1 ? ` · ${t.comments.length - 1} repl${t.comments.length === 2 ? "y" : "ies"}` : ""}${t.status === "resolved" ? " · resolved" : ""}</span></span></button>`;
          })
          .join("")
      : `<p class="empty-note">${mode ? "Click anything on the canvas to comment on it. Double-click first to pick a glyph or a layer in a group." : "No comments yet."}</p>`;
    onSelBtn.disabled = !host.selection().length || host.pinned() != null;
  }
  list.addEventListener("click", (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>("[data-thread]");
    if (r) open(r.dataset.thread!, true);
  });
  nameInput.value = commenter().name;
  nameInput.addEventListener("change", () => (nameInput.value = renameCommenter(nameInput.value).name));
  nameInput.addEventListener("keydown", (e) => e.key === "Enter" && nameInput.blur());
  resolvedBox.addEventListener("change", () => toggleResolved(resolvedBox.checked));
  onSelBtn.addEventListener("click", () => {
    const ref = host.selection()[0];
    if (ref) startDraft(ref, null);
  });

  function toggleResolved(on = !showResolved) {
    showResolved = on;
    resolvedBox.checked = on;
    host.toast(on ? "Showing resolved comments" : "Hiding resolved comments");
    drawPins();
    drawList();
  }

  function setMode(on: boolean) {
    mode = on;
    document.body.classList.toggle("commenting", on);
    if (on) panels.show("comments", panel, () => setMode(false));
    else {
      panels.hide("comments", panel);
      if (active && "draft" in active) close();
    }
    drawList();
  }

  // ---------- data ----------

  const upsert = (t: Thread) => {
    threads.set(t.id, t);
    if (active && "id" in active && active.id === t.id) renderPopover();
    drawPins();
    drawList();
  };
  const remove = (id: string) => {
    threads.delete(id);
    if (active && "id" in active && active.id === id) close();
    drawPins();
    drawList();
  };
  async function load() {
    try {
      const r = (await api("")) as { threads: Thread[] };
      threads.clear();
      for (const t of r.threads) threads.set(t.id, t);
      if (active && "id" in active) renderPopover();
      drawPins();
      drawList();
      if (wanted && threads.has(wanted)) {
        const id = wanted;
        wanted = null;
        open(id, true);
      }
    } catch {}
  }

  // ---------- wiring ----------

  btn.addEventListener("click", () => setMode(!mode));
  host.on("view", drawPins);
  host.on("draw", () => {
    if (!threads.size) load();
    else drawPins();
    // a thread opened from a ?c= link before the artboards were drawn showed its ref as gone
    if (active && "id" in active && pop.querySelector(".chip.gone")) {
      const t = threads.get(active.id);
      if (t && keyOf(t)) renderPopover();
    }
  });
  // targets move with renames and removals: the server knows where each thread points now
  host.on("doc", load);
  host.on("message", (m) => {
    const msg = m as { type: string; thread?: Thread; id?: string };
    if (msg.type === "thread" && msg.thread) upsert(msg.thread);
    else if (msg.type === "thread-deleted" && msg.id) remove(msg.id);
  });
  host.onCanvasClick((e, target) => {
    if (!mode) return false;
    if (e.button !== 0) return true;
    // a selected glyph, anchor or instance the click falls inside wins over its layer
    const chain: string[] = [];
    for (let el: Element | null = target; el && el !== host.stage; el = el.parentElement) {
      const r = el.getAttribute("data-ref") ?? (el as HTMLElement).dataset?.ref;
      if (r) chain.push(r);
    }
    const sel = host.selection().find((s) => chain.includes(s) || (s.includes(".anchor:") && chain[0] === s));
    const ref = sel ?? chain.find((r) => r.includes(".anchor:")) ?? host.pick(target);
    const w = host.toWorld(e.clientX, e.clientY);
    const ab = host.artboardAt(w);
    const pinRef = ref ?? ab?.id;
    if (!pinRef) return true;
    const b = host.refBox(pinRef);
    const rel: [number, number] | null = b && b.w > 0 && b.h > 0 ? [clamp((w[0] - b.x) / b.w, 0, 1), clamp((w[1] - b.y) / b.h, 0, 1)] : null;
    startDraft(pinRef, rel);
    return true;
  });
  host.onKey((e) => {
    if (e.key === "Escape") {
      if (active) return close(), true;
      if (mode) return setMode(false), true;
      return false;
    }
    if (e.code === "KeyC" && e.shiftKey) {
      if (!mode) setMode(true);
      return toggleResolved(), true;
    }
    if (e.code === "KeyC") {
      // like the siblings: C with a selection starts a comment on it
      const ref = host.selection()[0];
      if (mode) setMode(false);
      else if (ref && host.pinned() == null) setMode(true), startDraft(ref, null);
      else setMode(true);
      return true;
    }
    return false;
  });
  load();
}
