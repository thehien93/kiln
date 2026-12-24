import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyTransition, baseContext, decide, taskView, type DecideContext } from "../state/index.ts";
import type { Store } from "../store/index.ts";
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

export function makeDeps(store: Store, over: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    store, dependsOn: () => [], slotAvailable: () => true, isPaused: () => false, mayDispatch: () => ({ allow: true }),
    limits: { global: 10, perProject: 10 }, decideLimits: LIMITS, redact: (t) => t, leaseMs: LEASE_MS, ...over,
  };
}

type NewTask = { id: string; project: string; maxRuns: number; priority?: number };

/** Move a task one step through the state machine (the only way a test may change a state). */
export function step(store: Store, id: string, name: string, ctx: Partial<DecideContext> = {}): void {
  const t = store.getTask(id)!;
  const d = decide(taskView(t), { name }, { ...baseContext(LIMITS, (x) => x), ...ctx });
  if (d.kind !== "transition") throw new Error(`${name} on ${id}: ${d.message}`);
  applyTransition(store, id, taskView(t), d);
}

/** A task in QUEUED, reached the way the engine reaches it: INTAKE, then readiness-ok. */
export function queued(store: Store, input: NewTask): void {
  store.createTask({ id: input.id, project: input.project, maxRuns: input.maxRuns, priority: input.priority });
  step(store, input.id, "readiness-ok");
}

/** A task in RUNNING (stage implement) without a lease, as a worker leaves it between steps. */
export function makeRunning(store: Store, id: string, project = "p"): void {
  queued(store, { id, project, maxRuns: 10 });
  step(store, id, "claim", { depsSatisfied: true });
  step(store, id, "setup-ok", { skipsPlan: true });
}

/** What a task made by `makeRunning` looks like to a claim. */
export const RUNNING_EXPECT = { status: "RUNNING", stage: "implement", version: 1 } as const;

/** Every wait in these tests is bounded: a broken worker ends in a failed assertion within seconds, never in a spin or a hang. */
export async function bounded<T>(p: Promise<T>, what: string, ms = 3000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new assert.AssertionError({ message: `${what}: still running after ${ms} ms` })), ms); });
  try { return await Promise.race([p, t]); } finally { clearTimeout(timer); }
}
