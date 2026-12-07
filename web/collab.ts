// The collaboration layer on top of the viewer: comments, per-artboard notes, history and compare.
// Each module is built on ViewerHost (web/host.ts); the right side panel holds one of comments, notes or history.
import { type ViewerHost, sidePanels } from "./host";
import { initComments } from "./comments";
import { initHistory } from "./history";
import { initNotes } from "./notes";

export function initCollab(host: ViewerHost) {
  const panels = sidePanels(host);
  initHistory(host, panels); // first: compare takes every key while it's open
  initComments(host, panels);
  initNotes(host, panels);
  host.onKey((e) => {
    if (e.key === "Escape" && host.pinned() != null && !host.selection().length) return host.showVersion(null), true;
    return false;
  });
}
