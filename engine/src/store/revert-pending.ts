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

export function addPendingRevert(store: Store, project: string, target: string): void {
  requireText("project", project);
  requireText("target", target);
  store.transaction((db, now) => db.prepare("INSERT INTO revert_pending (project, target, seen_at) VALUES (?, ?, ?) ON CONFLICT(project, target) DO NOTHING").run(project, target, now));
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
