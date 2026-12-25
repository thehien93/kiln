import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plan } from "../contract/index.ts";
import { contractFiles, contractVersion, readPlan } from "../dossier/index.ts";
import type { Dossier } from "../dossier/index.ts";
import type { Store } from "../store/index.ts";
import { VERSION_EVENT } from "./replan.ts";

const versionOf = (p: unknown): unknown => (typeof p === "object" && p !== null && "version" in p ? p.version : undefined);

export type CurrentContract = { version: number; md: string; plan: Plan };

/**
 * The contract in force: ONE function for the evaluator, the diff check and everything else that reads "the contract". A re-plan writes
 * `contract.v<n>.md` and `plan.v<n>.json`; the event `contract.version` is written BEFORE those files, so a version counts only when its event
 * exists (version 1 has none) and its files are there. Reading version 1 after a re-plan would judge a head against a contract that was replaced.
 */
export function currentContract(store: Pick<Store, "listEvents">, dossier: Dossier, taskId: string): CurrentContract {
  const announced = new Set(store.listEvents(taskId).filter((e) => e.type === VERSION_EVENT).map((e) => versionOf(e.payload)));
  for (let v = contractVersion(dossier); v >= 1; v--) {
    if (v > 1 && !announced.has(v)) continue;
    const plan = readPlan(dossier, v);
    if (plan === undefined) continue;
    return { version: v, md: readFileSync(join(dossier.root, contractFiles(v).md), "utf8"), plan };
  }
  throw new Error("no contract is frozen for this task");
}
