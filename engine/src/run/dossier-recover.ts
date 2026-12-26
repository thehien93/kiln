import { acceptedManifest, compareStoredExpectation, pendingDifference } from "../checkpoint/index.ts";
import { DossierError, healJournal, sweepTempFiles } from "../dossier/index.ts";
import { redactorOf, say, word } from "./clean.ts";
import { bounded, describe, seedBaseline } from "./dossier-guard.ts";
import type { Look } from "./dossier-guard.ts";
import { writeEvent } from "./state.ts";
import type { RunDeps, TaskEnd } from "./types.ts";


export const HEALED_EVENT = "dossier.healed";

/** What a stored comparison found, as the same `Look` the live comparison makes. */
function storedLook(d: RunDeps, p: object): Look {
  const field = (k: string): unknown => Object.entries(p).find(([n]) => n === k)?.[1];
  const list = (k: string): string[] => { const v = field(k); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; };
  const why = field("why");
  if (typeof why === "string") return { unreadable: bounded(d, [why])[0] ?? say`the dossier cannot be read` };
  return { diff: { changed: list("changed"), added: list("added"), removed: list("removed") } };
}

/** A fenced store write that does nothing: it throws LOCK_LOST or LEASE_LOST, and writes nothing, when the right to write is gone. */
function holdsTheTask(d: RunDeps): void {
  d.store.transaction(() => undefined);
}

/**
 * The recovery of a task (called where the process holds the task's lease or lock: nobody else works on it, as for the other repairs):
 * 1. a run whose expected state is stored and whose comparison was never made (the process died between): compare now, the engine had
 *    not written anything yet, so any difference is foreign;
 * 2. a difference that nobody accepted blocks the task and names `kiln resume`; 3. prove the right to write is still held, then heal the journal; 4. sweep temp files (under the same proof
 *    every temp file, not only the old ones); both are idempotent: the second pass finds nothing and writes nothing; 5. after a
 *    `kiln resume`, the first run compares with the state the person accepted (`seedBaseline`), minus what this process writes or sweeps.
 */
export async function recoverDossier(d: RunDeps): Promise<TaskEnd | undefined> {
  const id = d.cfg.task.task_id;
  const redact = redactorOf(d.agentEnv);
  await compareStoredExpectation(d.store, d.dossier, redact); // normally made already, before the crash handoff (checkpoint/recover.ts)
  const pending = pendingDifference(d.store.listEvents(id));
  if (pending !== undefined && typeof pending.payload === "object" && pending.payload !== null) {
    const why = describe(d, storedLook(d, pending.payload)) ?? say`unknown`;
    return { status: "blocked", reason: "policy", detail: say`the dossier was changed outside the engine (${why}): a person must look, then run \`kiln resume <task.yaml>\` to accept it as it is` };
  }
  holdsTheTask(d); // the repairs below write files that no fence covers: only while the lock or the lease of the task is still ours
  try {
    const journal = healJournal(d.dossier);
    const swept = sweepTempFiles(d.dossier, 0);
    const accepted = acceptedManifest(d.store.listEvents(id));
    if (accepted !== undefined) seedBaseline(d, accepted, swept);
    if (journal > 0 || swept.length > 0) writeEvent(d, { taskId: id, type: HEALED_EVENT, payload: { journal, swept: bounded(d, swept) } });
  } catch (e) {
    if (!(e instanceof DossierError)) throw e;
    return { status: "blocked", reason: "policy", detail: say`the dossier cannot be repaired (${word(e.code)}): a person must look` };
  }
  return undefined;
}
