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

- **src/layers/**: one file per layer type (shapes.ts, path.ts, text.ts, group.ts, repeat.ts, use.ts, image.ts), each a `LayerKind` (src/layers/kind.ts): its interface, its line of `schemaDoc`, its JSON keys, `validate`, `build` (to a `Node` of geometry, glyphs or children), and optionally `defaultFill`, `children`/`rename` (compound layers), `instances` and the ref `parts` it has. src/layers/index.ts is the registry (`KINDS`) and the `Layer` union; a new type is a new file plus two lines there. Nothing else switches on `type`.
- **src/base.ts**: value types, `LayerBase` style fields, `Issue`, `LIMITS`, `COLOR_RE`, paint and font checks. Imports nothing, so kinds and schema.ts share it without cycles.
- **src/schema.ts**: doc types, `schemaDoc()` (composed from the kinds), the ref grammar (`layer`, `layer:n`, `layer.anchor:k`, `text.glyph:k`) and the generic `validate()` loop (ids, compound refs via `ctx.take`, style, transform). Compound layers (group, repeat) take *earlier* layers of the same artboard, each at most once, so the layer graph is a forest by construction. Colors land in SVG attributes, so `COLOR_RE` is a closed character set; keep it that way.
- **Symbols** (src/layers/use.ts): `doc.symbols: {name: {size?, layers}}`, placed by `use` layers (`symbol`, `at`, per-instance `overrides` of fill/stroke/opacity/hidden/text). Each symbol is its own id namespace (validated like an artboard's list, so compound layers inside work). render builds a use by building the symbol's list with every id prefixed `<use>/` (`buildLayers` in BuildCtx; compound refs rewritten through `rename`), so facts, `data-ref` and refs are `use/inner` paths (`badge/label.glyph:2`, nesting `a/b/c`, ≤ 8 deep). The ref grammar only gained the optional `/…` path. Aliases apply to the top id; ids inside a symbol get no aliases. `diff` reports a changed symbol as `symbols.<name>` plus every use that draws it; edit_layers op `symbol` creates/replaces/deletes/renames one. `checkSymbolGraph` refuses cycles and caps expanded layers (`MAX_DRAWN`).
- **Images** (src/layers/image.ts, src/assets.ts): `src` is the first 24 hex of the bytes' SHA-256; files live in R2 (`MEDIA`) at `<doc>/<src>` with w/h in custom metadata. The type comes from the bytes (PNG, JPEG); SVG is refused, and WebP too until resvg-wasm decodes it (2.6.2 draws it blank, so PNG export, render and PDF would lose it). render takes an `AssetSet` (natural sizes) like it takes fonts, and emits `href="asset:<src>"`; built.ts swaps that for `/api/docs/<doc>/assets/<src>` (viewer) or a data URI (SVG/PNG export, the render tool). A render with a missing asset isn't cached.
- **src/pdf.ts**: vector PDF written by hand from the `Node` tree (no library): geometry is already lines and cubics and text is outlines, so each node is PDF path operators; gradients are shading patterns, opacity and blend are ExtGStates (a transparency-group form XObject for compound layers), clips are `W n`, images are XObjects (JPEG passed through; PNG decoded by resvg in built.ts, un-premultiplied, alpha as SMask). Chosen over pdf-lib because pdf-lib has no gradients or clipping in its API (we'd write raw operators anyway) and adds ~0.5 MB. Not carried: blur, shadows, gradient stop alpha. src/color.ts turns CSS colors into RGB for it.
- **src/geometry.ts**: every shape becomes subpaths of absolute lines and cubics (arcs and quadratics converted), so transforms are exact, bounds tight and anchors countable. Also the path-data tokenizer. `toD()` is the only way path data reaches SVG: agent-written `d` strings are parsed and re-serialized, never passed through.
- **src/text.ts**: type setting with opentype.js. One glyph per character (no ligatures: opentype.js's GSUB throws on lookups it doesn't support, and it keeps `glyph:n` = nth visible character). Kerning on, tracking in 1/1000 em, per-glyph overrides.
- **src/fonts.ts**: Google Fonts families from Fontsource (static TTF, latin subset), bytes in the Cache API, parsed fonts in the isolate. `find_fonts` searches the same list.
- **src/render.ts**: doc + loaded fonts → per-artboard SVG (every element tagged `data-ref`) and `facts` for every ref (bounds, anchors with handles, glyph bounds, text lines, repeat instances, what draws what). Pure and synchronous.
- **src/built.ts**: Worker-only. Render cache by `<doc>:<version>` (versions are immutable) and PNG rasterizing with resvg-wasm (text is already outlines, so resvg needs no fonts).
- **src/doc-file.ts**: the `VectorDocFile` Durable Object (SQLite): meta, every version, aliases (old id → new id, or removed). Claims (`start_edit`, 10 min), `base_version` conflicts, scoped edits via `applyOps` (src/tree.ts), WebSocket broadcast. It never renders. No migration layer: a new column needs an explicit `ALTER TABLE` path.
- **src/mcp.ts**: stateless Streamable HTTP MCP server, 10 tools: `create_doc`, `get_doc`, `resolve`, `render` (PNG image content, optionally zoomed to refs), `start_edit`, `write_doc`, `edit_layers`, `release_edit`, `find_fonts`, `add_image` (URL or base64, 8 MB, 25 MP). `CONTRACT` is the server instructions: structural only, never taste. `errorKind()` classifies errors by message text; keep wording consistent.
- **src/index.ts**: router. `/mcp`, `/d/<doc>` (viewer page, CSP), `/api/docs` (create), `/api/docs/<id>` (state + render), `/ws`, `/artboards/<ab>.svg|png|pdf` and `/artboards.pdf` (export), `/assets` (POST raw image bytes) and `/assets/<src>` (GET).
- **web/viewer.ts**: plain TS, no framework. Inlines the Worker's SVG per artboard on a pan/zoom stage; click selects the top-level layer, double-click goes one level deeper (group → child, repeat → instance → source, text → glyph); anchors of a selected shape are clickable. The URL hash is the selection, so the address bar is always the link.

## Not built yet (v1 candidates)

Boolean ops / offset / outline stroke (Skia PathKit or paper.js; check maintenance before choosing), variable font axes (needs harfbuzzjs), type on a path and area type, image tracing, unused-asset cleanup in R2, PDF blur/shadow (would need rasterizing), comments and notes (port from infinite-cad), version history UI, auth/workspaces/billing (port from divs-and-spans), deploy config (create the `paths-and-points-media` R2 bucket).

## Conventions

- New viewer features get a keyboard shortcut and a visible `<kbd>` hint (see public/doc.html).
- Ids are addresses: renames go through `edit_layers` `rename` or `write_doc` `renames` so aliases are recorded.
- Never record docs, ids or text in analytics.
