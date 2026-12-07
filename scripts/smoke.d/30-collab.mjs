// Comments, notes and history: threads pinned to glyphs that follow renames, per-artboard notes
// guarded by base_version, the history and diff APIs, and the WebSocket hearing it all.
export const tools = ["comment", "write_notes"];

const token = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");

export async function run({ call, ok, base, UA }) {
  const doc = {
    artboards: [{
      id: "card", size: [600, 400], layers: [
        { id: "title", type: "text", text: "HELLO", at: [300, 220], font: { family: "Fraunces", weight: 800 }, size: 120, align: "center" },
        { id: "dot", type: "ellipse", center: [80, 80], radius: 20 },
      ],
    }],
  };
  const made = await call("create_doc", { name: "Collab", doc });
  const link = made.doc_link;
  const id = link.split("/").pop();
  const api = (path, init = {}) =>
    fetch(`${base}/api/docs/${id}${path}`, { ...init, headers: { ...UA, ...(init.body ? { "Content-Type": "application/json" } : {}) } }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const fresh = await api("/comments");
  ok(fresh.status === 200 && fresh.body.threads.length === 0, "a doc without comments lists none");

  const messages = [];
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/docs/${id}/ws`);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (m) => messages.push(JSON.parse(m.data));
  const heard = async (pred) => {
    for (let i = 0; i < 40 && !messages.some(pred); i++) await new Promise((r) => setTimeout(r, 50));
    return messages.some(pred);
  };

  // ---------- comments ----------

  const tooFar = await call("comment", { link: `${link}#title.glyph:9`, text: "Which glyph?" }, true);
  ok(tooFar.includes("has no glyph 9"), "a comment on a glyph that isn't there is refused");

  const posted = await call("comment", { link: `${link}#title.glyph:2`, text: "Should the E be lighter?" });
  ok(/\?c=[a-z0-9]{10}$/.test(posted.comment_link) && posted.pinned_to === "title.glyph:2", "comment pins a thread to a glyph");
  ok(await heard((m) => m.type === "thread" && m.thread.anchor.ref === "title.glyph:2"), "the WebSocket hears the comment");

  const me = { id: token(16), name: "Smoke Person", secret: token(32) };
  const personal = await api("/comments", { method: "POST", body: JSON.stringify({ ref: "card", rel: [0.9, 0.1], version: 1, body: "Room for a logo here?", author: me }) });
  ok(personal.status === 201 && personal.body.anchor.rel[0] === 0.9 && personal.body.target.status === "ok", "a person pins a comment to a point on an artboard");
  const thread = posted.comment_link.split("?c=")[1];
  const byPerson = await api(`/comments/${thread}`, { method: "POST", body: JSON.stringify({ body: "Yes, try 400.", author: me }) });
  ok(byPerson.body.comments.length === 2 && byPerson.body.comments[1].authorName === "Smoke Person", "a person replies in the viewer");

  const replied = await call("comment", { link: posted.comment_link, text: "Set the E to 400.", resolve: true });
  ok(replied.status === "resolved" && replied.replies === 2, "the agent replies and resolves");
  ok(await heard((m) => m.type === "thread" && m.thread.id === thread && m.thread.status === "resolved"), "the WebSocket hears the resolve");

  const someone = await api(`/comments/${personal.body.id}/${personal.body.comments[0].id}`, { method: "DELETE", body: JSON.stringify({ secret: token(32) }) });
  ok(someone.status === 403, "only the browser that wrote a comment can delete it");

  // a rename: the thread follows
  await call("edit_layers", { link, ops: [{ op: "rename", id: "title", to: "headline" }] });
  const after = await call("resolve", { link: posted.comment_link });
  ok(after.comment.pinned_to.status === "renamed" && after.comment.pinned_to.now === "headline.glyph:2", "the comment follows a rename");
  ok(after.refs[0].status === "renamed" && after.refs[0].chars === "E" && after.comment.comments.length === 3, "resolve on a comment link returns the thread and the glyph it's on now");
  const listed = await api("/comments");
  ok(listed.body.threads.find((t) => t.id === thread).target.ref === "headline.glyph:2", "the viewer API reports the thread's current ref");

  // removing the pinned layer of an open thread warns
  await call("comment", { link: posted.comment_link, resolve: false });
  const removed = await call("edit_layers", { link, ops: [{ op: "remove", id: "headline" }] });
  ok(removed.warnings[0].includes("has an open comment") && removed.open_comments, "removing a commented layer warns the agent");
  const got = await call("get_doc", { link });
  ok(got.open_comments.count === 2 && got.open_comments.threads.some((t) => t.removed), "get_doc lists open comments, detached ones marked");

  // ---------- notes ----------

  ok(got.notes.without_notes?.includes("card"), "get_doc says which artboards have no notes");
  const n1 = await call("write_notes", { link, markdown: "# Brief\n\nA greeting card. Keep [the dot](#dot) small.", base_version: 0 });
  ok(n1.notes_version === 1 && n1.artboard === "card" && !n1.warnings, "write_notes starts an artboard's notes");
  ok(await heard((m) => m.type === "notes" && m.notes.version === 1), "the WebSocket hears the notes");
  const staleNotes = await call("write_notes", { link, markdown: "overwrite", base_version: 0 }, true);
  ok(staleNotes.startsWith("Version conflict") && staleNotes.includes("v1"), "notes with a stale base_version are rejected");
  const noBase = await call("write_notes", { link, markdown: "overwrite" }, true);
  ok(noBase.includes("already has notes"), "notes without base_version are refused once they exist");
  const person = await api("/notes/card", { method: "PUT", body: JSON.stringify({ body: "# Brief\n\nEdited in the viewer. See [gone](#title).", baseVersion: 1, by: "Smoke Person" }) });
  ok(person.status === 200 && person.body.version === 2 && person.body.updatedBy === "Smoke Person", "a person edits notes in the viewer");
  const conflict = await api("/notes/card", { method: "PUT", body: JSON.stringify({ body: "x", baseVersion: 1, by: "Smoke Person" }) });
  ok(conflict.status === 409, "a stale viewer save is a 409");
  const withNotes = await call("get_doc", { link });
  ok(withNotes.notes.artboards[0].version === 2 && withNotes.notes.artboards[0].stale_refs[0].includes("#title was removed"), "get_doc returns notes and flags refs that no longer resolve");

  // ---------- history ----------

  const hist = await api("/history");
  ok(hist.body.versions[0].version === 3 && hist.body.versions.length === 4, "the history API lists every version, newest first");
  const old = await api("?v=1");
  ok(old.body.version === 1 && old.body.latest === 3 && old.body.render.facts.title, "the viewer API renders an old version read-only");
  const d = await api("/diff?from=1&to=3");
  ok(d.body.removed.includes("title") && d.body.added.includes("headline") === false, "diff says what changed between two versions");

  ws.close();
}
