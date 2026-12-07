// End-to-end check through a real MCP client: node scripts/smoke.mjs [baseUrl]
// Plays the agent: creates a doc, renders it, follows links to layers, glyphs, anchors and repeat
// instances, makes scoped edits, renames, and checks locks, version conflicts, the REST API and the WebSocket.
// Then runs every scripts/smoke.d/*.mjs in name order. Each feature adds its own file there:
//   export const tools = ["new_tool"];            // MCP tools it adds (the tool count check expects them)
//   export async function run({ call, raw, ok, base, UA, client, link }) { … }   // link: the core poster doc
import { readdirSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = process.argv[2] || "http://localhost:8788";
const UA = { "User-Agent": "pp-test/smoke" };
const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: UA } }));

let passed = 0;
const ok = (cond, msg) => {
  if (!cond) throw new Error(`✗ ${msg}`);
  passed++;
  console.log(`✓ ${msg}`);
};
const raw = async (name, args) => client.callTool({ name, arguments: args });
const call = async (name, args, expectError = false) => {
  const res = await raw(name, args);
  const text = res.content.find((c) => c.type === "text")?.text ?? "";
  if (!!res.isError !== expectError) throw new Error(`${name} ${expectError ? "should have failed" : "failed"}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const extDir = new URL("./smoke.d/", import.meta.url);
const extensions = [];
let files = [];
try {
  files = readdirSync(extDir).filter((f) => f.endsWith(".mjs")).sort();
} catch {}
for (const f of files) extensions.push({ name: f, ...(await import(new URL(f, extDir).href)) });

// ---------- the contract ----------

const CORE_TOOLS = ["create_doc", "edit_layers", "find_fonts", "get_doc", "release_edit", "render", "resolve", "start_edit", "write_doc"];
const expected = [...CORE_TOOLS, ...extensions.flatMap((e) => e.tools ?? [])].sort().join(",");
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort().join(",");
ok(names === expected, `lists ${tools.length} tools: ${names}`);
const instructions = client.getInstructions() || "";
ok(instructions.includes("Edit only what's linked") && instructions.includes("call resolve") && instructions.includes("Refs:"), "server instructions carry the contract and the format");

// ---------- a new doc ----------

const poster = {
  units: "px",
  swatches: { ink: "#1b1712", paper: "#f3ede2", sun: "#e8562a", gold: "#f6b04a" },
  fonts: { display: { family: "Fraunces", weight: 800 } },
  artboards: [{
    id: "poster", size: [1200, 1600], background: "paper", layers: [
      { id: "sun", type: "ellipse", center: [600, 640], radius: 300, fill: { linear: { angle: 90, stops: [["gold", 0], ["sun", 1]] } } },
      { id: "ray", type: "path", d: "M600 230 l14 70 h-28 z", fill: "ink" },
      { id: "rays", type: "repeat", of: "ray", radial: { count: 24, center: [600, 640] } },
      { id: "title", type: "text", text: "SOLSTICE", at: [600, 1260], font: "display", size: 200, align: "center", fill: "ink" },
    ],
  }],
};

const bad = await call("create_doc", { name: "Bad", doc: { artboards: [{ id: "a", size: [10, 10], layers: [{ id: "g", type: "group", of: ["x"] }, { id: "x", type: "rect", at: [0, 0], size: [1, 1] }] }] } }, true);
ok(bad.startsWith("Invalid doc") && bad.includes("comes after it"), "an invalid doc is rejected with the problem named");

const created = await call("create_doc", { name: "Solstice", doc: poster });
const link = created.doc_link;
ok(/\/d\/[a-z0-9]{14}$/.test(link) && created.version === 1, `created ${link} at v1`);
ok(created.warnings === "none", `renders without warnings (${JSON.stringify(created.warnings)})`);
const layers = created.artboards[0].layers;
ok(layers.find((l) => l.id === "ray").in === "rays" && layers.find((l) => l.id === "title").glyphs === 8, "the layer index knows what draws what and counts glyphs");

const got = await call("get_doc", { link });
ok(got.doc.version === 1 && got.json.artboards[0].layers.length === 4 && got.history.length === 2, "get_doc returns the doc, index and history");

// ---------- render ----------

const img = await raw("render", { link, size: 512 });
const image = img.content.find((c) => c.type === "image");
ok(image?.mimeType === "image/png" && Buffer.from(image.data, "base64").subarray(1, 4).toString() === "PNG", "render returns a PNG");
const zoom = await raw("render", { link: `${link}#title.glyph:2`, size: 256 });
const zmeta = JSON.parse(zoom.content.find((c) => c.type === "text").text);
ok(zmeta.view.w < 400, `render zooms to a glyph (view ${zmeta.view.w}×${zmeta.view.h})`);

// ---------- links ----------

const res = await call("resolve", { link: `${link}?v=1#title.glyph:2,ray.anchor:1,rays:7,sun,nope` });
const [glyph, anchor, inst, sun, nope] = res.refs;
ok(glyph.status === "ok" && glyph.kind === "glyph" && glyph.chars === "O" && glyph.bounds.w > 50, "resolves a glyph to its character and bounds");
ok(anchor.kind === "anchor" && anchor.at[0] === 600 && anchor.at[1] === 230, "resolves an anchor to its point");
ok(inst.kind === "instance" && inst.instance === 7 && inst.bounds, "resolves a repeat instance");
ok(sun.kind === "layer" && sun.bounds.w === 600 && sun.source.type === "ellipse" && sun.changed_since_seen === false, "resolves a layer with facts and its source");
ok(nope.status === "unknown", "an unknown ref says so");
ok(JSON.stringify(res.edit_scope.sort()) === JSON.stringify(["ray", "rays", "sun", "title"]), "edit_scope lists the layers to change");

// ---------- claims and scoped edits ----------

const claim = await call("start_edit", { link: `${link}#title.glyph:2`, task: "Turn the O into a sun" });
ok(claim.lock && claim.base_version === 1, "start_edit returns a lock");
const noLock = await call("edit_layers", { link, ops: [{ op: "update", id: "sun", set: { radius: 280 } }] }, true);
ok(noLock.includes("didn't pass its lock"), "a write without the lock is refused while claimed");
const edit = await call("edit_layers", {
  link,
  lock: claim.lock,
  base_version: 1,
  ops: [
    { op: "update", id: "title", set: { glyphs: { "2": { fill: "sun", rotate: 8 } } } },
    { op: "add", layer: { id: "underline", type: "line", from: [200, 1300], to: [1000, 1300], stroke: { color: "ink", width: 6, cap: "round" } }, after: "title" },
  ],
});
ok(edit.saved.version === 2 && edit.saved.changed.includes("title") && edit.saved.added.includes("underline"), "edit_layers changes only the named layers");
const stale = await call("edit_layers", { link, base_version: 1, ops: [{ op: "update", id: "sun", set: { radius: 280 } }] }, true);
ok(stale.startsWith("Version conflict") && stale.includes("title"), "a stale base_version is rejected and says what changed");
const badEdit = await call("edit_layers", { link, ops: [{ op: "update", id: "titel", set: { size: 100 } }] }, true);
ok(badEdit.includes('did you mean "title"'), "a typo gets did-you-mean");

const ren = await call("edit_layers", { link, ops: [{ op: "rename", id: "ray", to: "spike" }, { op: "move", id: "underline", to: "back" }] });
ok(ren.saved.renamed?.ray === "spike", "rename records the alias");
const after = await call("resolve", { link: `${link}#ray.anchor:2,rays` });
ok(after.refs[0].status === "renamed" && after.refs[0].now === "spike.anchor:2" && after.refs[1].contains[0] === "spike", "old links follow a rename, and the repeat now draws the new id");
const glyphNow = await call("resolve", { link: `${link}?v=1#title.glyph:2` });
ok(glyphNow.refs[0].override?.fill === "sun" && glyphNow.refs[0].changed_since_seen === true, "a glyph's override shows up, and the change since v1 is flagged");

const fonts = await call("find_fonts", { query: "fraunces" });
ok(fonts.families[0]?.family === "Fraunces" && fonts.families[0].weights.includes(800), "find_fonts finds a family with its weights");
const missingFont = await call("edit_layers", { link, ops: [{ op: "update", id: "title", set: { font: { family: "Fraunces", weight: 950 } } }] }, true);
ok(missingFont.includes("weight must be"), "a bad weight is rejected before rendering");

// ---------- REST + WebSocket ----------

const id = link.split("/").pop();
const state = await (await fetch(`${base}/api/docs/${id}`, { headers: UA })).json();
ok(state.version === 3 && state.render.artboards[0].svg.startsWith("<svg") && state.render.facts.title.glyphs.length === 8, "the viewer API returns the render and facts");
const svg = await fetch(`${base}/api/docs/${id}/artboards/poster.svg`, { headers: UA });
ok(svg.headers.get("content-type") === "image/svg+xml" && (await svg.text()).includes('data-ref="title.glyph:2"'), "SVG export carries glyph refs");
const png = await fetch(`${base}/api/docs/${id}/artboards/poster.png?scale=0.25`, { headers: UA });
ok(png.headers.get("content-type") === "image/png", "PNG export works");

const messages = [];
const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/docs/${id}/ws`);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
ws.onmessage = (m) => messages.push(JSON.parse(m.data));
await call("edit_layers", { link, ops: [{ op: "update", id: "sun", set: { radius: 280 } }] });
for (let i = 0; i < 40 && !messages.some((m) => m.type === "doc"); i++) await new Promise((r) => setTimeout(r, 50));
ok(messages.some((m) => m.type === "doc" && m.version === 4), "open viewers hear about every save");
ws.close();

for (const e of extensions) {
  console.log(`\n— ${e.name}`);
  await e.run({ call, raw, ok, base, UA, client, link });
}

console.log(`\n${passed} checks passed. Doc: ${link}`);
process.exit(0);
