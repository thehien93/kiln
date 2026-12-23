import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store/index.ts";
import type { DispatchDeps } from "./types.ts";

export const T0 = Date.UTC(2026, 0, 1);
export const LEASE_MS = 7 * 60_000;

/** A clock the test moves by hand. */
export function manualClock(start = T0): { now: () => Date; ms: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => new Date(t), ms: () => t, advance: (ms) => { t += ms; } };
}

export function tempDb(prefix: string): { dir: string; path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `kiln-${prefix}-`));
  return { dir, path: join(dir, "db.sqlite"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const LIMITS = { maxAttempts: 3, maxInfra: 3, maxMergeLaps: 3 };

export function makeDeps(store: Store, now: () => Date, over: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    store, now, dependsOn: () => [], isPaused: () => false, mayDispatch: () => ({ allow: true }),
    limits: { global: 10, perProject: 10 }, decideLimits: LIMITS, leaseMs: LEASE_MS, ...over,
  };
}

/** Put a task in RUNNING/implement the way the state machine would have left it (week 3 tests only). */
export function makeRunning(store: Store, id: string, project = "p"): void {
  store.createTask({ id, project, maxRuns: 10 });
  store.setTaskStatus(id, "RUNNING");
  // stage is written by the state machine; here, directly, to build a fixture
  store.commitTransition({
    taskId: id,
    expected: { status: "RUNNING", stage: null, resumeStage: null, attempts: 0, infra: 0, mergeLaps: 0, maxRuns: 10, runs: 0 },
    next: { status: "RUNNING", stage: "implement", resumeStage: null, attempts: 0, infra: 0, mergeLaps: 0, maxRuns: 10 },
    eventType: "test.fixture", payload: null,
  });
}
