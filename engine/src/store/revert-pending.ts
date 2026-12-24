import type { Row } from "./types.ts";
import { requireText } from "./types.ts";
import type { Store } from "./store.ts";

// Reverts that name a merge the store does not know yet. `target` is `sha:<40 hex>` or `pr:<number>`. Written BEFORE the
// source's cursor moves, so a crash between the two rescans the window and the insert is a no-op (PRIMARY KEY).

export interface PendingRevert {
  target: string;
  seenAt: string;
  reportedAt: string | null;
}

/** The most rows one project keeps. Reaching it is reported by the caller (`full`), never silent. */
export const MAX_PENDING_REVERTS = 1000;

/** `full`: the limit is reached and the row was NOT stored; the caller must not move its cursor. */
export function addPendingRevert(store: Store, project: string, target: string): "stored" | "exists" | "full" {
  requireText("project", project);
  requireText("target", target);
  return store.transaction((db, now) => {
    if (db.prepare("SELECT 1 FROM revert_pending WHERE project = ? AND target = ?").get(project, target)) return "exists";
    const n = (db.prepare("SELECT COUNT(*) AS n FROM revert_pending WHERE project = ?").get(project) as { n: number }).n;
    if (n >= MAX_PENDING_REVERTS) return "full";
    db.prepare("INSERT INTO revert_pending (project, target, seen_at) VALUES (?, ?, ?)").run(project, target, now);
    return "stored";
  });
}

/** Deletes rows that were reported before `cutoff` (an ISO time). A row that was never reported stays. Returns the count. */
export function prunePendingReverts(store: Store, project: string, cutoff: string): number {
  return store.transaction((db) => Number(db.prepare("DELETE FROM revert_pending WHERE project = ? AND reported_at IS NOT NULL AND reported_at < ?").run(project, cutoff).changes));
}

export function listPendingReverts(store: Store, project: string): PendingRevert[] {
  return store.transaction((db) =>
    (db.prepare("SELECT * FROM revert_pending WHERE project = ? ORDER BY seen_at, target").all(project) as Row[]).map((r) => ({
      target: r.target as string, seenAt: r.seen_at as string, reportedAt: (r.reported_at as string | null) ?? null,
    })),
  );
}

export function removePendingRevert(store: Store, project: string, target: string): void {
  store.transaction((db) => db.prepare("DELETE FROM revert_pending WHERE project = ? AND target = ?").run(project, target));
}

export function markPendingReported(store: Store, project: string, target: string): void {
  store.transaction((db, now) => db.prepare("UPDATE revert_pending SET reported_at = ? WHERE project = ? AND target = ?").run(now, project, target));
}
