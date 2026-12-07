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
| Esc | Clear the selection |
| C / ⌘C | Copy a link to the selection |
| F | Fit everything (or the selection) |
| L | Show or hide the layers panel |
| E | Export the artboard (SVG, PNG, PDF) or every artboard as one PDF |
| I, or drop a file | Upload a PNG or JPEG; its src goes to the clipboard for your agent |
| H | Hide the selection in this view only |
| + / − | Zoom |
| Drag, scroll | Pan |
| ⌘/Ctrl+scroll, pinch | Zoom |

## Export

SVG and PNG are exact (images are embedded as data URIs). PDF is vector: paths and outlined type as PDF curves, gradients as PDF shadings, opacity and blend modes kept, clips kept, images embedded at their own resolution (JPEG as-is). Pages are sized at 96 px per inch (1 px = 0.75 pt). Left out of PDF: blur and drop shadows, and the alpha of gradient stops (colors are kept).
