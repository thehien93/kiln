import { StoreError } from "./errors.ts";
import { assertCleanText } from "./transition.ts";
import type { Store } from "./store.ts";
import type { Row } from "./types.ts";
import { requireText } from "./types.ts";

// Two small tables of #168: where the reconciler has read the base branch to, and what it wants a person to see.

const SHA = /^[0-9a-f]{40}$/;

function assertSha(value: unknown, what: string): string {
  if (typeof value !== "string" || !SHA.test(value)) throw new StoreError("INVALID_ARGUMENT", `${what} must be a full lowercase sha`);
  return value;
}

/** The sha the reconciler has read the base branch up to and including, or undefined before the first read. A stored value that is not a sha is an error, never a position. */
export function readBaseCursor(store: Store, project: string): string | undefined {
  requireText("project", project);
  return store.transaction((db) => {
    const row = db.prepare("SELECT sha FROM base_cursor WHERE project = ?").get(project) as Row | undefined;
    return row === undefined ? undefined : assertSha(row.sha, "the stored cursor");
  });
}

/**
 * Moves the cursor from `expected` (what the caller read; null when there was none) to `next`, in one transaction. Only the
 * caller that still holds the value it read moves it: a slower process, or a second tick, never moves it back or sideways.
 */
export function setBaseCursor(store: Store, project: string, expected: string | null, next: string): "moved" | "unchanged" | "stale" {
  requireText("project", project);
  assertSha(next, "the cursor");
  if (expected !== null) assertSha(expected, "the expected cursor");
  return store.transaction((db, now) => {
    const row = db.prepare("SELECT sha FROM base_cursor WHERE project = ?").get(project) as Row | undefined;
    const have = row === undefined ? null : (row.sha as string);
    if (have !== expected) return have === next ? "unchanged" : "stale";
    if (have === next) return "unchanged";
    db.prepare("INSERT INTO base_cursor (project, sha, updated_at) VALUES (?, ?, ?) ON CONFLICT(project) DO UPDATE SET sha = excluded.sha, updated_at = excluded.updated_at").run(project, next, now);
    return "moved";
  });
}

/**
 * The way out of a cursor that cannot move (a read that is always too big, a cursor lost for good): the next read starts again
 * at the tip, and what lay between is not read. A person decides, so `by` is required and recorded as `human.intervention`
 * on the project's first task, as `kiln reverts clear` does. Returns whether a cursor was set.
 */
export function clearBaseCursor(store: Store, project: string, by: string): boolean {
  requireText("project", project);
  requireText("by", by);
  return store.transaction((db, now) => {
    const had = Number(db.prepare("DELETE FROM base_cursor WHERE project = ?").run(project).changes) > 0;
    const task = db.prepare("SELECT id FROM tasks WHERE project = ? ORDER BY created_at, id LIMIT 1").get(project) as { id: string } | undefined;
    if (had && task !== undefined) {
      db.prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, NULL, 'human.intervention', ?, ?)").run(task.id, JSON.stringify({ kind: "base_cursor_reset", by, at: now }), now);
    }
    return had;
  });
}

/** The only kinds a notice can have. A kind is a word the engine chose; the list is checked at the write. */
export const NOTICE_KINDS = [
  "deps-unsatisfiable", "ticket-edited-untrusted", "ticket-closed-untrusted", "ticket-edited-after-merge", "revert", "revert-unmatched",
  "revert-cap", "ac-mismatch", "quarantine", "base-rewritten", "base-cursor-lost", "base-read-cut", "base-commit-too-large",
  "comment-undecided", "comment-no-server-time", "base-baseline",
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** Rows kept per project and kind. One kind that outside text can fill (unmatched reverts) cannot push out another. */
export const MAX_NOTICES_PER_KIND = 100;
export const MAX_NOTICE_KEY_BYTES = 200;
export const MAX_NOTICE_TEXT_BYTES = 1000;
export const MAX_NOTICES_READ = 200;

export type Notice = {
  seq: number; project: string; kind: NoticeKind; key: string; taskId: string | null; text: string;
  firstAt: string; lastAt: string; count: number;
  /** How many older notices of this kind were replaced to make room: a reader that sees more than zero knows the list is not whole. */
  dropped: number;
};

/**
 * Writes a notice once per key: a repeat only raises `count` and `lastAt`, so a duty that calls it every tick for a ticket it
 * cannot comment on fills nothing. The text must already be clean (sanitized, redacted, cut): the write refuses what is not.
 * Returns true only for a new key. The oldest rows of the kind go when the kind is over `MAX_NOTICES_PER_KIND`, and the
 * newest row says how many went.
 */
export function recordNotice(store: Store, n: { project: string; kind: NoticeKind; key: string; taskId?: string; text: string }): boolean {
  requireText("project", n.project);
  if (!(NOTICE_KINDS as readonly string[]).includes(n.kind)) throw new StoreError("INVALID_ARGUMENT", "unknown notice kind");
  requireText("key", n.key);
  if (Buffer.byteLength(n.key) > MAX_NOTICE_KEY_BYTES) throw new StoreError("INVALID_ARGUMENT", `a notice key is at most ${MAX_NOTICE_KEY_BYTES} bytes`);
  assertCleanText("key", n.key);
  assertCleanText("text", n.text);
  if (n.taskId !== undefined) assertCleanText("taskId", n.taskId);
  if (Buffer.byteLength(n.text) > MAX_NOTICE_TEXT_BYTES) throw new StoreError("INVALID_ARGUMENT", `a notice text is at most ${MAX_NOTICE_TEXT_BYTES} bytes`);
  return store.transaction((db, now) => {
    const res = db.prepare("UPDATE human_notices SET count = count + 1, last_at = ? WHERE project = ? AND key = ?").run(now, n.project, n.key);
    if (Number(res.changes) > 0) return false;
    const prev = (db.prepare("SELECT COALESCE(MAX(dropped), 0) AS d FROM human_notices WHERE project = ? AND kind = ?").get(n.project, n.kind) as { d: number }).d;
    db.prepare("INSERT INTO human_notices (project, key, kind, task_id, text, first_at, last_at, count, dropped) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)")
      .run(n.project, n.key, n.kind, n.taskId ?? null, n.text, now, now, prev);
    const total = (db.prepare("SELECT COUNT(*) AS c FROM human_notices WHERE project = ? AND kind = ?").get(n.project, n.kind) as { c: number }).c;
    const over = total - MAX_NOTICES_PER_KIND;
    if (over > 0) {
      db.prepare("DELETE FROM human_notices WHERE seq IN (SELECT seq FROM human_notices WHERE project = ? AND kind = ? ORDER BY seq LIMIT ?)").run(n.project, n.kind, over);
      db.prepare("UPDATE human_notices SET dropped = ? WHERE project = ? AND key = ?").run(prev + over, n.project, n.key);
    }
    return true;
  });
}

/** Newest first, at most `limit` (never more than MAX_NOTICES_READ). `more` is true when older rows exist; `dropped` is the most any kind replaced. */
export function listNotices(store: Store, project: string, limit = 20): { notices: Notice[]; more: boolean; dropped: number } {
  requireText("project", project);
  const n = Math.min(Math.max(1, Math.trunc(limit)), MAX_NOTICES_READ);
  return store.transaction((db) => {
    const rows = db.prepare("SELECT * FROM human_notices WHERE project = ? ORDER BY seq DESC LIMIT ?").all(project, n + 1) as Row[];
    const dropped = (db.prepare("SELECT COALESCE(SUM(d), 0) AS s FROM (SELECT MAX(dropped) AS d FROM human_notices WHERE project = ? GROUP BY kind)").get(project) as { s: number }).s;
    return {
      notices: rows.slice(0, n).map((r) => ({
        seq: r.seq as number, project: r.project as string, kind: r.kind as NoticeKind, key: r.key as string, taskId: (r.task_id as string | null) ?? null, text: r.text as string,
        firstAt: r.first_at as string, lastAt: r.last_at as string, count: r.count as number, dropped: r.dropped as number,
      })),
      more: rows.length > n, dropped,
    };
  });
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MARKER = /^<!-- kiln:[a-z-]{1,20}(?: [A-Za-z0-9._-]{1,64})? -->$/;

/**
 * The engine's intent to post the comment `marker`, with the time to search from: GitHub's own time, taken from an answer of
 * GitHub BEFORE the search and the post (never the engine's clock, which can be minutes or days off). Written once; the first
 * writer wins when two processes race, and every caller then uses the stored time. Every comment of the engine with this marker
 * is newer than it.
 */
export function recordCommentIntent(store: Store, project: string, marker: string, githubAt: string): string {
  requireText("project", project);
  if (!MARKER.test(marker)) throw new StoreError("INVALID_ARGUMENT", "the marker is not of the form `<!-- kiln:name id -->`");
  if (!ISO.test(githubAt)) throw new StoreError("INVALID_ARGUMENT", "the intent time is not an ISO time in UTC");
  return store.transaction((db) => {
    db.prepare("INSERT INTO comment_intents (project, marker, at) VALUES (?, ?, ?) ON CONFLICT(project, marker) DO NOTHING").run(project, marker, githubAt);
    return (db.prepare("SELECT at FROM comment_intents WHERE project = ? AND marker = ?").get(project, marker) as { at: string }).at;
  });
}

export function readCommentIntent(store: Store, project: string, marker: string): string | undefined {
  requireText("project", project);
  return store.transaction((db) => (db.prepare("SELECT at FROM comment_intents WHERE project = ? AND marker = ?").get(project, marker) as { at: string } | undefined)?.at);
}

/**
 * The id of the comment of the engine for a marker, once it is known (written by the engine, or found in the list). From then on the
 * marker is certain and nothing is read from the tracker for it. The first id stays: a later call changes nothing.
 */
export function recordPostedComment(store: Store, project: string, marker: string, commentId: number): void {
  requireText("project", project);
  if (!MARKER.test(marker)) throw new StoreError("INVALID_ARGUMENT", "the marker is not of the form `<!-- kiln:name id -->`");
  if (!Number.isSafeInteger(commentId) || commentId <= 0) throw new StoreError("INVALID_ARGUMENT", "the comment id must be a positive integer");
  store.transaction((db) => { db.prepare("UPDATE comment_intents SET comment_id = ? WHERE project = ? AND marker = ? AND comment_id IS NULL").run(commentId, project, marker); });
}

export function postedCommentOf(store: Store, project: string, marker: string): number | undefined {
  requireText("project", project);
  const row = store.transaction((db) => db.prepare("SELECT comment_id FROM comment_intents WHERE project = ? AND marker = ?").get(project, marker) as { comment_id: number | null } | undefined);
  return row?.comment_id ?? undefined;
}

/** Replaces a stored intent time that was found to lie in the future. Only the row still holding `old` changes (compare-and-set). */
export function replaceCommentIntent(store: Store, project: string, marker: string, old: string, fresh: string): void {
  requireText("project", project);
  if (!ISO.test(fresh) || !ISO.test(old)) throw new StoreError("INVALID_ARGUMENT", "the intent time is not an ISO time in UTC");
  store.transaction((db) => { db.prepare("UPDATE comment_intents SET at = ? WHERE project = ? AND marker = ? AND at = ?").run(fresh, project, marker, old); });
}
