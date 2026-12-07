# Paths & Points

A vector canvas your LLM draws on over MCP. The agent writes layers (shapes, SVG paths, real type set from Google Fonts outlines, groups, clipping masks, repeats, reusable symbols, uploaded images) as JSON; you watch them render live and point back at any layer, repeat instance, anchor point or single glyph with a link. The agent resolves the link, edits just that, and renders a PNG to check its work.

```sh
npm install
npm run dev          # http://localhost:8788, MCP at /mcp
npm run smoke        # second terminal
```

Add `http://localhost:8788/mcp` to your agent as a Streamable HTTP MCP server, then ask it for a poster.

## Viewer keys

| Key | Does |
| --- | --- |
| Click | Select the top-level layer |
| Double-click | Go one level deeper (group child, repeat instance, a layer inside a symbol, glyph) |
| Shift+click | Add to the selection |
| Esc | Close a thread, comment mode or compare; clear the selection; then back to the latest version |
| C / ⌘C | Copy a link to the selection |
| F | Fit everything (or the selection) |
| L | Show or hide the layers panel |
| E | Export the artboard (SVG, PNG, PDF) or every artboard as one PDF |
| I, or drop a file | Upload a PNG or JPEG; its src goes to the clipboard for your agent |
| H | Hide the selection in this view only |
| M | Comment mode: click anything (a layer, or a glyph/anchor you double-clicked first) to pin a thread; opens the comments list |
| Shift+M | Show or hide resolved comments |
| N | Notes for the current artboard (markdown; ⌘↵ saves) |
| V | History: click a version to view it read-only (`?v=N&pin`) |
| D | Compare the version shown (or the one before latest) with the latest; O toggles side by side / onion skin, ←/→ the onion opacity |
| + / − | Zoom |
| Drag, scroll | Pan |
| ⌘/Ctrl+scroll, pinch | Zoom |

## Comments, notes and history

People pin comment threads to an artboard point, a layer, a repeat instance, an anchor or a glyph; pins follow the ref through renames. The agent sees open threads in `get_doc`, reads one with `resolve` on its comment link (`/d/<doc>?c=<id>`), and replies, resolves or starts threads with `comment`. Each artboard has a markdown notes doc that both sides edit (`write_notes`, guarded by `base_version`). Every version is kept: the history panel views any of them read-only and compares two side by side or as an onion skin, with added, changed and removed layers outlined.

## Export

SVG and PNG are exact (images are embedded as data URIs). PDF is vector: paths and outlined type as PDF curves, gradients as PDF shadings, opacity and blend modes kept, clips kept, images embedded at their own resolution (JPEG as-is). Pages are sized at 96 px per inch (1 px = 0.75 pt). Left out of PDF: blur and drop shadows, and the alpha of gradient stops (colors are kept).
