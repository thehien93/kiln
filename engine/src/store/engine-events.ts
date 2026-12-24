import type { CleanText } from "../state/clean.ts";
import type { Store } from "./store.ts";
import { requireText } from "./types.ts";

/** A row stays this small after cleaning. `CleanText` is already cut by `cleanText`; this is the bound of the table. */
export const MAX_ENGINE_EVENTS_READ = 200;
/** Rows kept per project: the oldest go when a new one is written, so a loop that fails every second cannot fill the disk. */
export const MAX_ENGINE_EVENTS_KEPT = 1000;

export type EngineEvent = { seq: number; project: string; kind: string; taskId: string | null; text: string; at: string };

/**
 * The one writer of `engine_events`. The text must be a `CleanText` (sanitized, redacted, cut), so a call that forgot to clean
 * does not compile. `kind` is a fixed word chosen by the engine, never text from outside.
 */
export function recordEngineEvent(store: Store, e: { project: string; kind: string; taskId?: string; text: CleanText }): void {
  requireText("project", e.project);
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(e.kind)) throw new TypeError("an engine event kind is a short fixed word");
  store.transaction((db, now) => {
    db.prepare("INSERT INTO engine_events (project, kind, task_id, text, at) VALUES (?, ?, ?, ?, ?)").run(e.project, e.kind, e.taskId ?? null, e.text, now);
    db.prepare("DELETE FROM engine_events WHERE project = ? AND seq <= (SELECT MAX(seq) FROM engine_events WHERE project = ?) - ?").run(e.project, e.project, MAX_ENGINE_EVENTS_KEPT);
  });
}

/** The newest rows, newest first, at most `limit` (never more than MAX_ENGINE_EVENTS_READ): the reader says when it cut. */
export function listEngineEvents(store: Store, project: string, limit = 20): { events: EngineEvent[]; more: boolean } {
  const n = Math.min(Math.max(1, Math.trunc(limit)), MAX_ENGINE_EVENTS_READ);
  return store.transaction((db) => {
    const rows = db.prepare("SELECT seq, project, kind, task_id, text, at FROM engine_events WHERE project = ? ORDER BY seq DESC LIMIT ?").all(project, n + 1) as
      { seq: number; project: string; kind: string; task_id: string | null; text: string; at: string }[];
    return { events: rows.slice(0, n).map((r) => ({ seq: r.seq, project: r.project, kind: r.kind, taskId: r.task_id, text: r.text, at: r.at })), more: rows.length > n };
  });
}
