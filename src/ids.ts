const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Random id from a-z0-9. Doc ids are long enough to act as capability URLs pre-auth. */
export function randomId(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

export const newDocId = () => randomId(14);
export const newLockToken = () => randomId(20);
export const newThreadId = () => randomId(10);
export const newCommentId = () => randomId(10);

export interface ParsedLink {
  docId: string;
  /** Refs from the #fragment, as written: artboard | layer | layer:n | layer.anchor:k | text.glyph:k. */
  refs: string[];
  /** ?v=<n>: the version the person was looking at when they copied the link. */
  version?: number;
  /** ?c=<thread>: a comment thread. */
  commentId?: string;
}

/**
 * Accepts any of:
 *   https://host/d/<doc>
 *   https://host/d/<doc>?v=<n>#<ref>,<ref>,…
 *   https://host/d/<doc>?c=<thread>[#<ref>]
 *   <doc>  |  <doc>#<ref>,…
 */
export function parseLink(input: string): ParsedLink | null {
  const s = input.trim();
  const m = s.match(/(?:^|\/d\/)([a-z0-9]{14})\/?(\?[^#\s]*)?(?:#(\S*))?$/);
  if (!m) return null;
  const v = m[2]?.match(/[?&]v=(\d+)/)?.[1];
  const c = m[2]?.match(/[?&]c=([a-z0-9]{6,32})/)?.[1];
  let frag = m[3] ?? "";
  try {
    frag = decodeURIComponent(frag);
  } catch {}
  const refs = frag.split(",").map((r) => r.trim()).filter(Boolean);
  return { docId: m[1], refs, ...(v ? { version: Number(v) } : {}), ...(c ? { commentId: c } : {}) };
}

export const links = (origin: string) => ({
  doc: (docId: string) => `${origin}/d/${docId}`,
  refs: (docId: string, refs: string[], version?: number) =>
    `${origin}/d/${docId}${version ? `?v=${version}` : ""}${refs.length ? `#${refs.join(",")}` : ""}`,
  comment: (docId: string, threadId: string) => `${origin}/d/${docId}?c=${threadId}`,
});
