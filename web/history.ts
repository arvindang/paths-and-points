// History: every version newest first (summary, what changed, who, when). Clicking one views it read-only
// (?v=N&pin); Back to latest returns. D compares the version shown (or the one before latest) with the latest.
// Ported in spirit from Infinite CAD's web/history.ts.
import { $, type SidePanels, type ViewerHost, ago, escapeHtml, who } from "./host";
import { initCompare } from "./compare";

interface VersionInfo { version: number; summary: string; by: string; at: number; changed: string[] }

export function initHistory(host: ViewerHost, panels: SidePanels) {
  const panel = $("historyPanel"), btn = $("historyBtn"), list = panel.querySelector<HTMLElement>(".list")!;
  const bar = $("pinnedBar");
  const compare = initCompare(host);
  let on = false;
  let versions: VersionInfo[] | null = null;

  async function load() {
    try {
      const r = await fetch(`/api/docs/${host.docId}/history?limit=200`);
      versions = ((await r.json()) as { versions: VersionInfo[] }).versions;
    } catch {
      versions = [];
    }
    render();
  }

  function render() {
    btn.setAttribute("aria-pressed", String(on));
    const p = host.pinned();
    bar.hidden = p == null;
    if (p != null) {
      bar.querySelector(".what")!.textContent = `Viewing v${p} of ${host.latest()} · read-only`;
    }
    if (!on) return;
    if (!versions) {
      list.innerHTML = `<p class="empty-note">Loading…</p>`;
      return;
    }
    const shown = host.shownVersion(), latest = host.latest();
    list.innerHTML = versions
      .map((v) => {
        const chips = v.changed.slice(0, 8).map((id) => `<span class="chip" data-ref="${escapeHtml(id)}">${escapeHtml(id)}</span>`).join("");
        const more = v.changed.length > 8 ? `<span class="more">+${v.changed.length - 8}</span>` : "";
        return `<div class="h-row${v.version === shown ? " on" : ""}" data-v="${v.version}" role="button" tabindex="0">
          <div class="h-top"><b>v${v.version}</b>${v.version === latest ? `<span class="tag-latest">latest</span>` : ""}<span class="grow"></span><span class="h-when" title="${new Date(v.at).toLocaleString()}">${ago(v.at)}</span></div>
          <div class="h-sum">${escapeHtml(v.summary)}</div>
          <div class="h-by">${who(v.by)}</div>
          ${chips || more ? `<div class="h-chips">${chips}${more}</div>` : ""}
          ${v.version !== latest ? `<button class="btn sm" data-act="compare" title="Compare v${v.version} with the latest">Compare</button>` : ""}
        </div>`;
      })
      .join("");
  }

  list.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const row = t.closest<HTMLElement>("[data-v]");
    if (!row) return;
    const v = Number(row.dataset.v);
    if (t.closest("[data-act=compare]")) return void compare.open(v, host.latest());
    host.showVersion(v === host.latest() ? null : v);
  });
  list.addEventListener("keydown", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-v]");
    if (row && e.key === "Enter") host.showVersion(Number(row.dataset.v) === host.latest() ? null : Number(row.dataset.v));
  });
  bar.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "latest") host.showVersion(null);
    if (act === "compare" && host.pinned() != null) compare.open(host.pinned()!, host.latest());
  });

  function toggle(open = !on) {
    on = open;
    if (on) {
      panels.show("history", panel, () => toggle(false));
      load();
    } else panels.hide("history", panel);
    render();
  }

  /** D: the shown past version against the latest, or the version before the latest. */
  function compareDefault() {
    const latest = host.latest();
    const from = host.pinned() ?? latest - 1;
    if (from < 0 || from === latest) return host.toast("Nothing to compare yet");
    compare.open(from, latest);
  }

  btn.addEventListener("click", () => toggle());
  host.on("draw", render);
  host.on("doc", () => (on ? load() : render()));
  host.onKey((e) => {
    if (compare.isOpen()) return compare.key(e);
    if (e.key === "v" || e.key === "V") return toggle(), true;
    if (e.key === "d" || e.key === "D") return compareDefault(), true;
    return false;
  });
}
