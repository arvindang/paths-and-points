# Paths & Points

A vector canvas your LLM draws on over MCP. The agent writes layers (shapes, SVG paths, real type set from Google Fonts outlines, groups, clipping masks, repeats, reusable symbols, uploaded images) as JSON; you watch them render live and point back at any layer, repeat instance, anchor point or single glyph with a link. The agent resolves the link, edits just that, and renders a PNG to check its work.

```sh
npm install
npm run dev          # http://localhost:8788, MCP at /mcp
npm run smoke        # second terminal
```

Add `http://localhost:8788/mcp` to your agent as a Streamable HTTP MCP server, then ask it for a poster.

## What the agent can draw

- **Shapes and paths**: rect, ellipse, polygon, star, line, and SVG path data, with fills, strokes, gradients, opacity, blend modes, blur and shadows.
- **Path ops**: boolean (union, subtract, intersect, exclude), offset, outline stroke and simplify. Sources stay in the doc, so they're still editable and linkable.
- **Type**: any Google Fonts family, shaped with kerning, ligatures and OpenType features, variable axes, area type that wraps and justifies, and type on a path. Each glyph is addressable.
- **Structure**: groups, clipping masks, repeats (in a line, on a grid or around a center), reusable symbols with per-instance overrides, and PNG/JPEG images.

## MCP tools

| Tool | What |
|---|---|
| `create_doc` | New doc (optionally with its first version); returns the link |
| `get_doc` | Doc JSON, layer index per artboard with measured bounds, warnings, history, open comments, notes |
| `resolve` | What a link's `#refs` point at now: live, renamed or removed, the layer's JSON, measured facts (bounds, anchors, glyphs), and whether it changed since the person looked. A comment link (`?c=<id>`) returns the thread |
| `render` | An artboard as a PNG, or a close-up of given refs |
| `start_edit` | Claim the doc for 10 min with a task and the refs you'll touch |
| `write_doc` | Replace the whole doc (`renames` keeps links) |
| `edit_layers` | The scoped edit |
| `release_edit` | Give up a claim |
| `find_fonts` | Search Google Fonts families, with weights and variable axes |
| `add_image` | Add a PNG or JPEG from a URL or base64 |
| `comment` | Reply to, resolve or start a comment thread |
| `write_notes` | Replace an artboard's notes (whole markdown doc, with `base_version`) |

## Viewer keys

| Key | Does |
| --- | --- |
| Click | Select the top-level layer |
| Double-click | Go one level deeper (group child, repeat instance, a layer inside a symbol, glyph) |
| Shift+click | Add to the selection |
| Tab / Shift+Tab | Select the next / previous top-level layer (revealed if off screen) |
| Esc | Close a thread, comment mode, compare, or the history or notes panel; clear the selection; then back to the latest version |
| ⌘C / Ctrl+C | Copy a link to the selection (or the doc); copies highlighted text instead when there is some |
| F | Fit everything (or the selection) |
| Shift+1 / Shift+0 | Fit everything / zoom to 100% |
| L | Show or hide the layers panel |
| E | Export the artboard (SVG, PNG, PDF) or every artboard as one PDF |
| I, or drop a file | Upload a PNG or JPEG; its src goes to the clipboard for your agent |
| Shift+H | Hide the selection in this view only |
| C | Comment mode: click anything (a layer, or a glyph/anchor you double-clicked first) to pin a thread; with a selection, starts a comment on it. ↵ sends, Shift+↵ is a new line |
| Shift+C | Show or hide resolved comments |
| N | Notes for the current artboard (markdown; ⌘↵ saves) |
| H | History: click a version to view it read-only (`?v=N&pin`); ↑/↓ step through versions |
| D | Compare the version shown (or the one before latest) with the latest; O toggles side by side / onion skin, ←/→ the onion opacity |
| + / − | Zoom |
| Drag, Space+drag, scroll | Pan |
| ⌘/Ctrl+scroll, pinch | Zoom |

## Comments, notes and history

People pin comment threads to an artboard point, a layer, a repeat instance, an anchor or a glyph; pins follow the ref through renames. The agent sees open threads in `get_doc`, reads one with `resolve` on its comment link (`/d/<doc>?c=<id>`), and replies, resolves or starts threads with `comment`. Each artboard has a markdown notes doc that both sides edit (`write_notes`, guarded by `base_version`). Every version is kept: the history panel views any of them read-only and compares two side by side or as an onion skin, with added, changed and removed layers outlined.

## Export

SVG and PNG are exact (images are embedded as data URIs). PDF is vector: paths and outlined type as PDF curves, gradients as PDF shadings, opacity and blend modes kept, clips kept, images embedded at their own resolution (JPEG as-is). Pages are sized at 96 px per inch (1 px = 0.75 pt). Left out of PDF: blur and drop shadows, and the alpha of gradient stops (colors are kept).

## Deploy

Live at [pathsandpoints.com](https://pathsandpoints.com) (`www` redirects there). `npm run deploy` ships it; a fresh account first needs the R2 bucket: `npx wrangler r2 bucket create paths-and-points-media`.

## License

[FSL-1.1-ALv2](LICENSE.md). Use, modify and self-host it for anything except a competing hosted service; each version becomes Apache 2.0 two years after it's released.
