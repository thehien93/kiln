// Helpers for the budget tests. Not a test file.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLimits } from "../contract/index.ts";
import type { Project } from "../contract/index.ts";
import { Store } from "../store/index.ts";
import { COST_EVENT } from "./spend.ts";

export const NOW = new Date("2026-12-24T10:00:00Z");

export function openStore(at: () => Date = () => NOW): { store: Store; dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "kiln-budget-"));
  const path = join(dir, "kiln.sqlite");
  return { store: Store.open(path, { clock: at }), dir, path };
}

export const limits = (l: NonNullable<Project["limits"]>): ReturnType<typeof resolveLimits> => resolveLimits({ limits: l });

/** A run that ended with the cost it reported. */
export function costedRun(store: Store, taskId: string, usd: number): number {
  const run = store.reserveRun(taskId, "implement");
  store.appendEvent({ taskId, runId: run.id, type: COST_EVENT, payload: { usd } });
  store.finishRun(run.id, "done");
  return run.id;
}
