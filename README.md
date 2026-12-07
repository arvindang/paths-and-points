# Paths & Points

A vector canvas your LLM draws on over MCP. The agent writes layers (shapes, SVG paths, real type set from Google Fonts outlines, groups, clipping masks, repeats) as JSON; you watch them render live and point back at any layer, repeat instance, anchor point or single glyph with a link. The agent resolves the link, edits just that, and renders a PNG to check its work.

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
| Double-click | Go one level deeper (group child, repeat instance, glyph) |
| Shift+click | Add to the selection |
| Esc | Clear the selection |
| C / ⌘C | Copy a link to the selection |
| F | Fit everything (or the selection) |
| L | Show or hide the layers panel |
| E | Export the artboard (SVG, PNG) |
| H | Hide the selection in this view only |
| + / − | Zoom |
| Drag, scroll | Pan |
| ⌘/Ctrl+scroll, pinch | Zoom |
