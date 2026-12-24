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

/** The most rows one project keeps. At the limit the oldest REPORTED rows go first; if none is reported the caller gets `full`. */
export const MAX_PENDING_REVERTS = 1000;
const META_CAP = "meta:cap";

/** `full`: the limit is reached, no reported row could make room, and the row was NOT stored: the caller must not move its cursor. */
export function addPendingRevert(store: Store, project: string, target: string): "stored" | "exists" | "full" {
  requireText("project", project);
  requireText("target", target);
  return store.transaction((db, now) => {
    if (db.prepare("SELECT 1 FROM revert_pending WHERE project = ? AND target = ?").get(project, target)) return "exists";
    const count = (): number => (db.prepare("SELECT COUNT(*) AS n FROM revert_pending WHERE project = ? AND target NOT LIKE 'meta:%'").get(project) as { n: number }).n;
    if (count() >= MAX_PENDING_REVERTS) {
      db.prepare("DELETE FROM revert_pending WHERE rowid = (SELECT rowid FROM revert_pending WHERE project = ? AND reported_at IS NOT NULL AND target NOT LIKE 'meta:%' ORDER BY reported_at, seen_at LIMIT 1)").run(project);
      if (count() >= MAX_PENDING_REVERTS) return "full";
    }
    db.prepare("INSERT INTO revert_pending (project, target, seen_at) VALUES (?, ?, ?)").run(project, target, now);
    return "stored";
  });
}

/** Records that the limit was hit. True only the first time, so a person is told once. Stays set until `clearPendingCap`. */
export function flagPendingCap(store: Store, project: string): boolean {
  return store.transaction((db, now) => Number(db.prepare("INSERT INTO revert_pending (project, target, seen_at) VALUES (?, ?, ?) ON CONFLICT(project, target) DO NOTHING").run(project, META_CAP, now).changes) > 0);
}

/** While set, a person has not looked at an overflowing revert list: dependents must be treated as not satisfied. */
export function pendingCapReached(store: Store, project: string): boolean {
  return store.transaction((db) => db.prepare("SELECT 1 FROM revert_pending WHERE project = ? AND target = ?").get(project, META_CAP) !== undefined);
}

/** A person looked. */
export function clearPendingCap(store: Store, project: string): void {
  store.transaction((db) => db.prepare("DELETE FROM revert_pending WHERE project = ? AND target = ?").run(project, META_CAP));
}

/** Deletes rows that were reported before `cutoff` (an ISO time). A row that was never reported stays. Returns the count. */
export function prunePendingReverts(store: Store, project: string, cutoff: string): number {
  return store.transaction((db) => Number(db.prepare("DELETE FROM revert_pending WHERE project = ? AND reported_at IS NOT NULL AND reported_at < ?").run(project, cutoff).changes));
}

export function listPendingReverts(store: Store, project: string): PendingRevert[] {
  return store.transaction((db) =>
    (db.prepare("SELECT * FROM revert_pending WHERE project = ? AND target NOT LIKE 'meta:%' ORDER BY seen_at, target").all(project) as Row[]).map((r) => ({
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

/** Rows of one project, or of all (`project` undefined), oldest first, for `kiln reverts`. */
export function listAllPendingReverts(store: Store, project?: string): (PendingRevert & { project: string })[] {
  return store.transaction((db) =>
    ((project === undefined
      ? db.prepare("SELECT * FROM revert_pending WHERE target NOT LIKE 'meta:%' ORDER BY seen_at, project, target").all()
      : db.prepare("SELECT * FROM revert_pending WHERE project = ? AND target NOT LIKE 'meta:%' ORDER BY seen_at, target").all(project)) as Row[]).map((r) => ({
      project: r.project as string, target: r.target as string, seenAt: r.seen_at as string, reportedAt: (r.reported_at as string | null) ?? null,
    })),
  );
}

export interface ClearedReverts { cleared: number; remaining: number; capLifted: boolean }

/**
 * A person looked (`kiln reverts clear`). Deletes the chosen rows (`"all"` or exact targets), writes `human.intervention` with who and
 * when on a task of the project, and lifts the cap when fewer than MAX_PENDING_REVERTS rows remain; all in ONE transaction.
 * Nothing to clear is a count of 0 and no event.
 */
export function clearPendingReverts(store: Store, project: string, which: "all" | readonly string[], by: string): ClearedReverts {
  requireText("project", project);
  requireText("by", by);
  return store.transaction((db, now) => {
    const rows = (db.prepare("SELECT target FROM revert_pending WHERE project = ? AND target NOT LIKE 'meta:%'").all(project) as { target: string }[]).map((r) => r.target);
    const chosen = which === "all" ? rows : rows.filter((t) => which.includes(t));
    for (const t of chosen) db.prepare("DELETE FROM revert_pending WHERE project = ? AND target = ?").run(project, t);
    const remaining = rows.length - chosen.length;
    const capLifted = remaining < MAX_PENDING_REVERTS && db.prepare("DELETE FROM revert_pending WHERE project = ? AND target = ?").run(project, META_CAP).changes > 0;
    const task = db.prepare("SELECT id FROM tasks WHERE project = ? ORDER BY created_at, id LIMIT 1").get(project) as { id: string } | undefined;
    if (chosen.length > 0 && task !== undefined) {
      db.prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, NULL, 'human.intervention', ?, ?)").run(task.id, JSON.stringify({ kind: "reverts_cleared", by, at: now, cleared: chosen.length, remaining }), now);
    }
    return { cleared: chosen.length, remaining, capLifted };
  });
}
