// What the viewer (web/viewer.ts) hands the collaboration modules (comments, notes, history, compare),
// plus small helpers they share. Ported in spirit from Infinite CAD's web/host.ts and web/shared.ts.

export type Vec2 = [number, number];
export interface Box { x: number; y: number; w: number; h: number }

export interface ViewerHost {
  docId: string;
  stage: HTMLElement;
  /** The version shown (a past one while pinned) and the doc's latest. */
  shownVersion(): number;
  latest(): number;
  /** Past version being viewed read-only, or null for the live doc. */
  pinned(): number | null;
  showVersion(v: number | null): void;
  artboards(): { id: string; size: Vec2 }[];
  /** Ids drawn in the shown version (artboards and layers). */
  has(id: string): boolean;
  /** A ref's box in world units, or null when it isn't in the shown render. */
  refBox(ref: string): Box | null;
  /** World units → stage px. */
  toScreen(b: Box): Box;
  /** Client px → world units. */
  toWorld(clientX: number, clientY: number): Vec2;
  /** The artboard under a world point, with its origin. */
  artboardAt(p: Vec2): { id: string; origin: Vec2; size: Vec2 } | null;
  /** What a click on `target` would select (top-level layer, or the artboard). */
  pick(target: Element): string | null;
  selection(): string[];
  select(refs: string[]): void;
  /** Pan/zoom to show these refs. */
  focus(refs: string[]): void;
  currentArtboard(): string | undefined;
  toast(msg: string): void;
  /** Set the stage's right inset (px) for a side panel. */
  setRightInset(px: number): void;
  /** Events: "draw" (a render shown), "view" (pan, zoom or selection), "message" (WebSocket, detail = msg), "doc" (a save landed). */
  on(event: "draw" | "view" | "message" | "doc", fn: (detail?: unknown) => void): void;
  /** Keys: return true when handled. Runs for keys the viewer doesn't own. */
  onKey(fn: (e: KeyboardEvent) => boolean): void;
  /** Canvas clicks: return true to take the click (no selection change). */
  onCanvasClick(fn: (e: PointerEvent, target: Element) => boolean): void;
}

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

/** localStorage is a per-viewer convenience only; it can throw or be empty. */
export const prefs = {
  get<T>(key: string, fallback: T): T {
    try {
      const v = localStorage.getItem(`pp:${key}`);
      return v === null ? fallback : (JSON.parse(v) as T);
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(`pp:${key}`, JSON.stringify(value));
    } catch {}
  },
};

/** Docs this browser opened, newest first, for the home page. Only a convenience: forgetting one never touches the doc. */
export interface Recent { id: string; name: string; at: number }
export function rememberDoc(id: string, name: string) {
  const list = prefs.get<Recent[]>("recent", []).filter((r) => r.id !== id);
  prefs.set("recent", [{ id, name, at: Date.now() }, ...list].slice(0, 12));
}
export function forgetDoc(id: string) {
  prefs.set("recent", prefs.get<Recent[]>("recent", []).filter((r) => r.id !== id));
}

const token = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
const ADJECTIVES = ["Amber", "Brisk", "Cobalt", "Dusky", "Ember", "Fern", "Gilded", "Hazel", "Indigo", "Jade", "Kindly", "Lucid", "Mossy", "Nimble", "Ochre", "Plucky", "Quiet", "Rosy", "Sage", "Teal", "Umber", "Vivid", "Witty", "Zesty"];
const ANIMALS = ["Otter", "Heron", "Lynx", "Finch", "Badger", "Marten", "Gecko", "Ibis", "Koala", "Lemur", "Moth", "Newt", "Orca", "Puffin", "Quail", "Raven", "Stoat", "Tapir", "Vole", "Wren", "Yak", "Zebu"];
const pick = <T,>(list: T[]) => list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length];

/** Who you are when you comment: a random name and id kept in this browser, and a key that lets only this browser delete what it wrote. */
export interface Commenter { id: string; name: string; secret: string }
export function commenter(): Commenter {
  let me = prefs.get<Commenter | null>("commenter", null);
  if (!me || !/^[a-z0-9]{16}$/.test(me.id) || !/^[a-z0-9]{32}$/.test(me.secret) || !me.name) {
    me = { id: token(16), secret: token(32), name: `${pick(ADJECTIVES)} ${pick(ANIMALS)}` };
    prefs.set("commenter", me);
  }
  return me;
}
export function renameCommenter(name: string): Commenter {
  const me = { ...commenter(), name: name.replace(/\s+/g, " ").trim().slice(0, 40) || commenter().name };
  prefs.set("commenter", me);
  return me;
}

/** A steady color per author, so the same person reads the same everywhere. */
export function authorColor(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 58% 46%)`;
}

/** "now", "5m", "3h", "2d", then a date. long: "just now", "5m ago", … */
export function ago(ts: number, long = false) {
  const s = (Date.now() - ts) / 1000;
  const sfx = long ? " ago" : "";
  if (s < 60) return long ? "just now" : "now";
  if (s < 3600) return `${Math.floor(s / 60)}m${sfx}`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${sfx}`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d${sfx}`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "agent:claude" → "✦ claude", "person" → "Someone". */
export function who(by: string) {
  const i = by.indexOf(":");
  const kind = i < 0 ? by : by.slice(0, i), name = i < 0 ? "" : by.slice(i + 1);
  if (kind === "agent") return `<span class="agent">✦ ${escapeHtml(name || "agent")}</span>`;
  return escapeHtml(name || (kind === "person" ? "Someone" : kind));
}

/** One right side panel at a time (comments, notes, history). */
export interface SidePanels {
  show(name: string, el: HTMLElement, close: () => void): void;
  hide(name: string, el: HTMLElement): void;
  isOpen(name: string): boolean;
}
export function sidePanels(host: ViewerHost): SidePanels {
  let open: { name: string; el: HTMLElement; close: () => void } | null = null;
  const inset = () => host.setRightInset(open && innerWidth > 720 ? open.el.offsetWidth : 0);
  addEventListener("resize", inset);
  return {
    show(name, el, close) {
      if (!el.dataset.closeWired) {
        el.dataset.closeWired = "1";
        el.querySelector("[data-close]")?.addEventListener("click", () => open?.el === el && open.close());
      }
      if (open && open.name !== name) {
        const prev = open;
        open = null;
        prev.close();
      }
      open = { name, el, close };
      el.hidden = false;
      document.body.classList.add("side-open");
      inset();
    },
    hide(name, el) {
      el.hidden = true;
      if (open?.name !== name) return;
      open = null;
      document.body.classList.remove("side-open");
      inset();
    },
    isOpen: (name) => open?.name === name,
  };
}
