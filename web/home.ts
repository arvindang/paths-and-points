const mcp = document.getElementById("mcp")!;
mcp.textContent = `${location.origin}/mcp`;
document.getElementById("newDoc")!.addEventListener("click", async () => {
  const res = await fetch("/api/docs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Untitled" }) });
  const j = (await res.json()) as { link?: string };
  if (j.link) location.href = j.link;
});
