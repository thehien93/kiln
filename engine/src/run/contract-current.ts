import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plan } from "../contract/index.ts";
import { contractFiles, contractVersion, readPlan } from "../dossier/index.ts";
import type { Dossier } from "../dossier/index.ts";
import type { Store } from "../store/index.ts";

/** A re-plan announces its version with this event BEFORE it writes the files of the version. */
export const VERSION_EVENT = "contract.version";

const versionOf = (p: unknown): unknown => (typeof p === "object" && p !== null && "version" in p ? p.version : undefined);

export type CurrentContract = { version: number; md: string; plan: Plan };

/**
 * The contract in force: ONE function for every reader in `run/` (the implementer's brief, the planner, the progress, the evaluator, the diff
 * check, the PR body, the step floor, the re-plan). A version counts only when its event `contract.version` exists (version 1 has none) and BOTH
 * its files are there; a kill during a re-plan leaves a version that does not count, so every reader gets the same one, and the re-plan is owed
 * again. `undefined` before the first contract is frozen. `readPlan(d)` and `contractVersion(d)` without this function are for the dossier module
 * and its tests only (a ratchet).
 */
export function currentContract(store: Pick<Store, "listEvents">, dossier: Dossier, taskId: string): CurrentContract | undefined {
  const announced = new Set(store.listEvents(taskId).filter((e) => e.type === VERSION_EVENT).map((e) => versionOf(e.payload)));
  for (let v = contractVersion(dossier); v >= 1; v--) {
    if (v > 1 && !announced.has(v)) continue;
    const plan = readPlan(dossier, v);
    if (plan === undefined) continue;
    return { version: v, md: readFileSync(join(dossier.root, contractFiles(v).md), "utf8"), plan };
  }
  return undefined;
}

/** `currentContract` for the places where a missing contract is a bug of the caller. */
export function mustContract(store: Pick<Store, "listEvents">, dossier: Dossier, taskId: string): CurrentContract {
  const c = currentContract(store, dossier, taskId);
  if (c === undefined) throw new Error("no contract is frozen for this task");
  return c;
}

/** 0 before the first contract, then 1, and one more for each re-plan that was agreed. */
export const contractNumber = (store: Pick<Store, "listEvents">, dossier: Dossier, taskId: string): number => currentContract(store, dossier, taskId)?.version ?? 0;
