import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Store } from "../store/index.ts";
import { taskView } from "./context.ts";
import type { TaskView } from "./types.ts";

/**
 * Test support: a task in exactly the position `view` describes (state, stage, counters, runs), so a test can drive
 * decide() and applyTransition() from any row of the table. Lives here because only engine/src/state/ writes task state
 * (ratchet task-state-writes). It cannot create runs (only engine/src/budget/ reserves them), so `view.runs` must be 0. `dbPath` is the file the store was opened on.
 */
export function seedTask(store: Store, dbPath: string, id: string, project: string, view: TaskView): void {
  assert.equal(view.runs, 0, "a seeded task has no runs");
  store.createTask({ id, project, maxRuns: view.maxRuns, status: view.state });
  const raw = new DatabaseSync(dbPath);
  raw.prepare("UPDATE tasks SET stage = ?, resume_stage = ?, attempts = ?, infra = ?, merge_laps = ? WHERE id = ?").run(view.stage, view.resumeStage, view.attempts, view.infra, view.mergeLaps, id);
  raw.close();
  assert.deepEqual(taskView(store.getTask(id)!), view, "the store holds the task as described");
}
