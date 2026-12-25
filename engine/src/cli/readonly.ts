import type { DatabaseSync } from "node:sqlite";
import type { StoreEvent } from "../store/index.ts";

/** The reading side of the commands that only show things: they open the database read only, so they never migrate it or change its mode. */
export type EventSource = { listProjectEvents(project: string, types: readonly string[], limit: number): StoreEvent[] };

/** The query of `Store.listProjectEvents`, through a read-only handle. */
export function eventsOf(db: DatabaseSync): EventSource {
  return {
    listProjectEvents: (project, types, limit) =>
      (db.prepare(`SELECT e.* FROM events e JOIN tasks t ON t.id = e.task_id WHERE t.project = ? AND e.type IN (${types.map(() => "?").join(",")}) ORDER BY e.seq DESC LIMIT ?`).all(project, ...types, limit) as Record<string, unknown>[])
        .map((r) => ({ seq: r.seq as number, taskId: r.task_id as string, runId: (r.run_id as number | null) ?? null, type: r.type as string, payload: JSON.parse(r.payload as string), at: r.at as string })),
  };
}

export const hasTable = (db: DatabaseSync, name: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

export type QuarantineView = { projectId: string; slotId: string; taskId: string; leftover: string[]; error: string; at: string };

/** The stored quarantine list; empty for a database from before the table existed. */
export function quarantineOf(db: DatabaseSync, project: string | undefined): QuarantineView[] {
  if (!hasTable(db, "slot_quarantine")) return [];
  const rows = (project === undefined
    ? db.prepare("SELECT * FROM slot_quarantine ORDER BY project_id, slot_index").all()
    : db.prepare("SELECT * FROM slot_quarantine WHERE project_id = ? ORDER BY slot_index").all(project)) as Record<string, unknown>[];
  return rows.map((r) => ({ projectId: r.project_id as string, slotId: r.slot_id as string, taskId: r.task_id as string, leftover: JSON.parse(r.leftover as string) as string[], error: r.error as string, at: r.at as string }));
}
