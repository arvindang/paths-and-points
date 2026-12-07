# AGENTS.md

Guidance for coding agents (Claude Code, Codex) in this repository. CLAUDE.md imports it.

Paths & Points is a vector canvas that LLMs draw on over MCP: the agent writes a declarative JSON layer doc (shapes, SVG paths, real type, groups, repeats), the Worker renders it to SVG, the viewer shows it live, and people point back at layers, repeat instances, anchor points or single glyphs with links like `/d/<doc>?v=4#title.glyph:3,horizon.anchor:2`. Sibling of Infinite CAD (`../infinite-cad`, 3D) and Divs & Spans (`../divs-and-spans`, HTML/CSS), built on the same bones: one Cloudflare Worker, one Durable Object per doc, capability-URL ids, claims + base_version, aliases so links survive renames. v0: not deployed, no custom domain.

## Commands

```sh
npm run dev         # wrangler dev on :8788 (builds web/ to public/js first)
npm run smoke       # in a second terminal: end-to-end MCP run against :8788 (pass a base URL to target another host)
npm run typecheck   # tsc for the worker (src/) and the viewer (web/), separate tsconfigs
npm run build:web   # esbuild web/viewer.ts, web/home.ts -> public/js (gitignored)
```

No unit tests. Verification is `typecheck` plus `smoke` (scripts/smoke.mjs plays the agent through a real MCP client). It runs the core flow, then every `scripts/smoke.d/*.mjs` (each exports `tools`, the MCP tools it adds, and `run(ctx)`); the exact tool list is the core nine plus those, so a feature that adds a tool declares it in its own smoke file. The kernel runs under plain `node` (type stripping): no TS parameter properties or enums in src/.

## Architecture

- **src/layers/**: one file per layer type (shapes.ts, path.ts, text.ts, group.ts, repeat.ts), each a `LayerKind` (src/layers/kind.ts): its interface, its line of `schemaDoc`, its JSON keys, `validate`, `build` (to a `Node` of geometry, glyphs or children), and optionally `defaultFill`, `children`/`rename` (compound layers), `instances` and the ref `parts` it has. src/layers/index.ts is the registry (`KINDS`) and the `Layer` union; a new type is a new file plus two lines there. Nothing else switches on `type`.
- **src/base.ts**: value types, `LayerBase` style fields, `Issue`, `LIMITS`, `COLOR_RE`, paint and font checks. Imports nothing, so kinds and schema.ts share it without cycles.
- **src/schema.ts**: doc types, `schemaDoc()` (composed from the kinds), the ref grammar (`layer`, `layer:n`, `layer.anchor:k`, `text.glyph:k`) and the generic `validate()` loop (ids, compound refs via `ctx.take`, style, transform). Compound layers (group, repeat) take *earlier* layers of the same artboard, each at most once, so the layer graph is a forest by construction. Colors land in SVG attributes, so `COLOR_RE` is a closed character set; keep it that way.
- **src/geometry.ts**: every shape becomes subpaths of absolute lines and cubics (arcs and quadratics converted), so transforms are exact, bounds tight and anchors countable. Also the path-data tokenizer. `toD()` is the only way path data reaches SVG: agent-written `d` strings are parsed and re-serialized, never passed through.
- **src/text.ts**: type setting with opentype.js. One glyph per character (no ligatures: opentype.js's GSUB throws on lookups it doesn't support, and it keeps `glyph:n` = nth visible character). Kerning on, tracking in 1/1000 em, per-glyph overrides.
- **src/fonts.ts**: Google Fonts families from Fontsource (static TTF, latin subset), bytes in the Cache API, parsed fonts in the isolate. `find_fonts` searches the same list.
- **src/render.ts**: doc + loaded fonts → per-artboard SVG (every element tagged `data-ref`) and `facts` for every ref (bounds, anchors with handles, glyph bounds, text lines, repeat instances, what draws what). Pure and synchronous.
- **src/built.ts**: Worker-only. Render cache by `<doc>:<version>` (versions are immutable) and PNG rasterizing with resvg-wasm (text is already outlines, so resvg needs no fonts).
- **src/doc-file.ts**: the `VectorDocFile` Durable Object (SQLite): meta, every version, aliases (old id → new id, or removed). Claims (`start_edit`, 10 min), `base_version` conflicts, scoped edits via `applyOps` (src/tree.ts), WebSocket broadcast. It never renders. No migration layer: a new column needs an explicit `ALTER TABLE` path.
- **src/mcp.ts**: stateless Streamable HTTP MCP server, 9 core tools: `create_doc`, `get_doc`, `resolve`, `render` (PNG image content, optionally zoomed to refs), `start_edit`, `write_doc`, `edit_layers`, `release_edit`, `find_fonts`; plus `comment` and `write_notes` (collaboration). `CONTRACT` is the server instructions: structural only, never taste. `errorKind()` classifies errors by message text; keep wording consistent.
- **src/collab.ts**: types shared by the DO, MCP and viewer for comments (threads pinned to a ref + `rel` point on its bounds; `target` is where the ref points now, following aliases), per-artboard notes and version diffs. The DO creates the `threads`/`comments` and `notes` tables lazily on first write; reads never create them. Notes follow artboard renames.
- **src/index.ts**: router. `/mcp`, `/d/<doc>` (viewer page, CSP), `/api/docs` (create), `/api/docs/<id>` (state + render), `/ws`, `/artboards/<ab>.svg|png` (export), `?v=<n>` (a past version), `/history`, `/diff?from&to`, `/comments[/<thread>[/<comment>]]`, `/notes[/<artboard>]`.
- **web/viewer.ts**: plain TS, no framework. Inlines the Worker's SVG per artboard on a pan/zoom stage; click selects the top-level layer, double-click goes one level deeper (group → child, repeat → instance → source, text → glyph); anchors of a selected shape are clickable. The URL hash is the selection, so the address bar is always the link. It hands a `ViewerHost` (web/host.ts) to web/collab.ts, which wires web/comments.ts (pins, thread popover, list), web/notes.ts (+ web/markdown.ts), web/history.ts (versions, `?v=N&pin` read-only view) and web/compare.ts (side by side / onion skin from the SVG export, diff boxes from facts).

## Not built yet (v1 candidates)

Boolean ops / offset / outline stroke (Skia PathKit or paper.js; check maintenance before choosing), variable font axes (needs harfbuzzjs), type on a path and area type, symbols, image layers (R2) and tracing, restoring an old version, PDF export, auth/workspaces/billing (port from divs-and-spans), deploy config.

## Conventions

- New viewer features get a keyboard shortcut and a visible `<kbd>` hint (see public/doc.html).
- Ids are addresses: renames go through `edit_layers` `rename` or `write_doc` `renames` so aliases are recorded.
- Never record docs, ids or text in analytics.
