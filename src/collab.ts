// Shapes shared by the Worker, the VectorDocFile Durable Object and the viewer: comments, notes and
// history. Pure types and constants (the viewer imports this too), so no Worker or DOM types here.

export type AuthorKind = "person" | "agent";
export type ThreadStatus = "open" | "resolved";

/** What the viewer sends; the secret is never returned. */
export interface CommentAuthorIn {
  id: string;
  name: string;
  secret: string;
}

export interface CommentAnchor {
  /** As pinned: artboard | layer | layer:n | layer.anchor:k | text.glyph:k. A point on an artboard pins to the artboard id. */
  ref: string;
  /** Where on the ref's bounds the pin sits, 0..1 each way ([0.5,0.5] is the middle). null: its top-right corner. */
  rel: [number, number] | null;
  /** Doc version the commenter was looking at. */
  version: number;
}

export type RefTargetStatus = "ok" | "renamed" | "removed" | "unknown";

/** What a pinned ref points at in the current doc. */
export interface RefTarget {
  status: RefTargetStatus;
  /** Current ref: the anchor's (ok), its new form (renamed), null (removed). */
  ref: string | null;
  /** Version of the rename or removal. */
  since?: number;
  /** unknown only, e.g. why the ref no longer fits. */
  message?: string;
}

export interface ThreadComment {
  id: string;
  authorId: string;
  authorName: string;
  authorKind: AuthorKind;
  body: string;
  createdAt: number;
}

export interface Thread {
  id: string;
  anchor: CommentAnchor;
  target: RefTarget;
  status: ThreadStatus;
  resolvedBy: string | null;
  resolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Oldest first; [0] is the opener. */
  comments: ThreadComment[];
}

export interface OrphanedComment {
  threadId: string;
  ref: string;
  excerpt: string;
}

/** One artboard's notes. version 0 = none yet. */
export interface ArtboardNotes {
  artboard: string;
  body: string;
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
  updatedByKind: AuthorKind | null;
}

export interface VersionDiff {
  from: number;
  to: number;
  added: string[];
  changed: string[];
  removed: string[];
}

/** WebSocket messages for the collaboration layer (the doc's own messages are in doc-file.ts). */
export type CollabMessage =
  | { type: "thread"; thread: Thread }
  | { type: "thread-deleted"; id: string }
  | { type: "notes"; notes: ArtboardNotes };

export const LIMITS_COLLAB = { commentChars: 4000, notesChars: 20000, repliesPerThread: 200, threads: 2000 };
