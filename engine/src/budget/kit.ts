// Helpers for the budget tests. Not a test file.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveLimits } from "../contract/index.ts";
import type { Project } from "../contract/index.ts";
import { Store } from "../store/index.ts";
import { COST_EVENT } from "./spend.ts";

export const NOW = new Date("2026-12-24T10:00:00Z");

/** A store whose clock the test moves: `at(iso)` sets the time that reservations, ends and events are stamped with. */
export function openStore(start: Date = NOW): { store: Store; dir: string; path: string; at: (iso: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "kiln-budget-"));
  const path = join(dir, "kiln.sqlite");
  let now = start;
  return { store: Store.open(path, { clock: () => now }), dir, path, at: (iso) => { now = new Date(iso); } };
}

export const limits = (l: NonNullable<Project["limits"]>): ReturnType<typeof resolveLimits> => resolveLimits({ limits: l });

/** A run that ended with the cost it reported. */
export function costedRun(store: Store, taskId: string, usd: number): number {
  const run = store.reserveRun(taskId, "implement");
  store.appendEvent({ taskId, runId: run.id, type: COST_EVENT, payload: { usd } });
  store.finishRun(run.id, "done");
  return run.id;
}

/** An event with text that is not JSON, which Store.appendEvent cannot write: a damaged database. */
export function rawEvent(path: string, taskId: string, runId: number | null, type: string, payload: string): void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, ?, ?, ?, '2026-12-24T10:00:00.000Z')").run(taskId, runId, type, payload);
  db.close();
}
