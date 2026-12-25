import { requireText } from "./types.ts";
import type { Row } from "./types.ts";
import { clearQuarantine, listQuarantine, saveQuarantine } from "./scheduler-store.ts";
import type { Store } from "./store.ts";

// What the reconciler adds on top of the scheduler's `slot_quarantine` rows (migration 4): whether a person was told, whether a
// person cleared the cause, and the last retry. One row per quarantined slot, kept in its own table so migration 4 is untouched.

export interface QuarantineRow {
  slotId: string;
  taskId: string | null;
  leftover: readonly string[];
  error: string;
  at: string;
  reportedAt: string | null;
  clearedAt: string | null;
  retriedAt: string | null;
}

function stateOf(store: Store, projectId: string): Map<string, Row> {
  return store.transaction((db) => new Map((db.prepare("SELECT * FROM slot_quarantine_state WHERE project_id = ?").all(projectId) as Row[]).map((r) => [r.slot_id as string, r])));
}

function upsert(store: Store, projectId: string, slotId: string, column: "reported_at" | "cleared_at" | "retried_at", at: string, retryError: string | null): void {
  requireText("slotId", slotId);
  store.transaction((db) => {
    db.prepare("INSERT INTO slot_quarantine_state (project_id, slot_id) VALUES (?, ?) ON CONFLICT(project_id, slot_id) DO NOTHING").run(projectId, slotId);
    db.prepare(`UPDATE slot_quarantine_state SET ${column} = ?, retry_error = COALESCE(?, retry_error) WHERE project_id = ? AND slot_id = ?`).run(at, retryError, projectId, slotId);
  });
}

/** The quarantine list of one project with the reconciler's state, read from the database (not from any pool memory). */
export function listQuarantineRows(store: Store, projectId: string): QuarantineRow[] {
  const state = stateOf(store, projectId);
  return listQuarantine(store, projectId).map((q) => {
    const s = state.get(q.slotId);
    return {
      slotId: q.slotId, taskId: q.taskId === "" ? null : q.taskId, leftover: q.leftover, error: q.error, at: q.at,
      reportedAt: (s?.reported_at as string | null | undefined) ?? null, clearedAt: (s?.cleared_at as string | null | undefined) ?? null,
      retriedAt: (s?.retried_at as string | null | undefined) ?? null,
    };
  });
}

/** Quarantine a slot (the scheduler's row; the slot index is the trailing number of the slot id, 0 when there is none). */
export function addQuarantineRow(store: Store, projectId: string, q: Pick<QuarantineRow, "slotId" | "taskId" | "leftover" | "error" | "at">): void {
  const index = /([0-9]+)$/.exec(q.slotId)?.[1];
  saveQuarantine(store, { projectId, slotId: q.slotId, slotIndex: index === undefined ? 0 : Number(index), taskId: q.taskId ?? "", leftover: q.leftover, error: q.error, at: q.at });
}

export function markQuarantineReported(store: Store, projectId: string, slotId: string, at: string): void {
  upsert(store, projectId, slotId, "reported_at", at, null);
}

/** A person says the cause is fixed: the reconciler may retry the slot once. */
export function markQuarantineCleared(store: Store, projectId: string, slotId: string, at: string): void {
  upsert(store, projectId, slotId, "cleared_at", at, null);
}

export function noteQuarantineRetry(store: Store, projectId: string, slotId: string, at: string, error: string): void {
  upsert(store, projectId, slotId, "retried_at", at, error);
}

/** The slot is gone for good: its row and its state go together. */
export function removeQuarantineRow(store: Store, projectId: string, slotId: string): void {
  store.transaction((db) => db.prepare("DELETE FROM slot_quarantine_state WHERE project_id = ? AND slot_id = ?").run(projectId, slotId));
  clearQuarantine(store, projectId, slotId);
}
