import { $, escapeHtml, forgetDoc, prefs, rememberDoc, type Recent } from "./host";

const mcp = $<HTMLInputElement>("mcpUrl");
mcp.value = `${location.origin}/mcp`;

let toastTimer = 0;
function toast(msg: string) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), 2200);
}

$("copyMcp").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(mcp.value);
    toast("MCP server URL copied");
  } catch {
    mcp.select();
    toast("Press Ctrl+C to copy");
  }
});
mcp.addEventListener("focus", () => mcp.select());

function renderRecent() {
  const recent = prefs.get<Recent[]>("recent", []);
  $("recentHead").hidden = !recent.length;
  $("recent").innerHTML = recent
    .map(
      (r) =>
        `<li><a href="/d/${encodeURIComponent(r.id)}"><span>${escapeHtml(r.name)}</span><time>${new Date(r.at).toLocaleDateString()}</time></a>` +
        `<button class="forget" type="button" data-id="${escapeHtml(r.id)}" title="Remove from this list (the doc isn't deleted)" aria-label="Remove ${escapeHtml(r.name)} from recent">×</button></li>`,
    )
    .join("");
}
renderRecent();
$("recent").addEventListener("click", (e) => {
  const id = (e.target as Element).closest<HTMLElement>(".forget")?.dataset.id;
  if (!id) return;
  forgetDoc(id);
  renderRecent();
  toast("Removed from recent. The doc itself is still there.");
});

$("newForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const name = (new FormData(form).get("name") as string).trim() || "Untitled";
  const btn = form.querySelector("button")!;
  btn.disabled = true;
  try {
    const res = await fetch("/api/docs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    const j = (await res.json()) as { id?: string; link?: string };
    if (!res.ok || !j.link) throw new Error();
    if (j.id) rememberDoc(j.id, name);
    location.href = j.link;
  } catch {
    btn.disabled = false;
    toast("Couldn't create the doc. Try again.");
  }
});
