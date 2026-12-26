import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagedPool, type DispatchDeps, type RunContext } from "../scheduler/index.ts";
import { Store } from "../store/index.ts";
import type { SlotPool, Slot, SlotOptions } from "../workspace/index.ts";
import { EngineStartError, startEngine } from "./engine.ts";
import type { EngineOptions, Stage } from "./engine.ts";

export { EngineStartError };

/** Every wait in a test is bounded: a broken engine ends in a failed assertion, never in a hang (L144). */
export async function bounded<T>(p: Promise<T>, what: string, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${what}: still pending after ${ms} ms`)), ms); });
  try { return await Promise.race([p, t]); } finally { clearTimeout(timer); }
}

export const fakeSlot = (o: SlotOptions): Promise<Slot> => Promise.resolve({ projectId: o.projectId, slotId: o.slotId, key: `${o.projectId}.${o.slotId}`, ports: o.ports ?? {} } as unknown as Slot);

export type Kit = {
  dir: string; store: Store; pool: SlotPool; log: string[]; lines: string[]; ctl: AbortController;
  options: (over?: Omit<Partial<EngineOptions>, "workers"> & { runTask?: (c: RunContext) => Promise<void>; workers?: Partial<EngineOptions["workers"]> }) => EngineOptions;
  deps: () => DispatchDeps;
};

export function makeKit(project = "p", size = 3, lockTtlMs?: number): Kit {
  const dir = mkdtempSync(join(tmpdir(), "kiln-start-"));
  const store = Store.open(join(dir, "kiln.sqlite"), { clock: () => new Date(), ...(lockTtlMs === undefined ? {} : { lockTtlMs }) });
  const log: string[] = [];
  const lines: string[] = [];
  const ctl = new AbortController();
  const pool = createManagedPool({ store, projectId: project, size, slot: {} as never, report: () => undefined, create: fakeSlot, destroy: async () => undefined });
  const deps = (): DispatchDeps => ({
    store, dependsOn: () => [], slotAvailable: () => true, isPaused: () => false, mayDispatch: () => ({ allow: true }),
    limits: { global: 10, perProject: 10 }, decideLimits: { maxAttempts: 3, maxInfra: 3, maxMergeLaps: 3 }, redact: (t) => t, leaseMs: 7 * 60_000,
  });
  const options: Kit["options"] = (over = {}) => {
    const { runTask, workers, ...rest } = over;
    return {
      project, store, signal: ctl.signal, redact: (t) => t, line: (s) => lines.push(s),
      checkConfig: async () => { log.push("config"); return []; }, recover: async () => { log.push("recover"); },
      leftoverSlots: async () => { log.push("slots"); }, tick: async () => { log.push("tick"); }, finalizePass: async () => undefined, tickMs: 5, stopMs: 500,
      workers: { deps: deps(), runTask: runTask ?? (async () => { ctl.abort(); }), slots: { pool, alert: () => undefined }, pollMs: 5, ...workers },
      stage: (s: Stage) => log.push(`stage:${s}`),
      ...rest,
    };
  };
  return { dir, store, pool, log, lines, ctl, options, deps };
}

export const run = (o: EngineOptions): Promise<number> => startEngine(o);

/** Waits (bounded) until `cond` holds. */
export async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`${what}: not reached after ${ms} ms`);
    await new Promise((r) => setTimeout(r, 2));
  }
}
