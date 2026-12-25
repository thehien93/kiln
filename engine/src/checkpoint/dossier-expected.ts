import { DossierError, diffSnapshots, snapshotDossierAsync } from "../dossier/index.ts";
import type { Dossier, DossierDiff, Manifest } from "../dossier/index.ts";
import { sanitize } from "../context/fence.ts";
import type { Store, StoreEvent } from "../store/index.ts";

/** The dossier of a task as the engine left it before an agent run (run/dossier-guard.ts stores it), and the comparison made after. */
export const EXPECTED_EVENT = "dossier.expected";
export const CHECKED_EVENT = "dossier.checked";
/** A person looked (`kiln resume <task>`) and took the dossier as it is: the manifest is the new basis of comparison. */
export const ACCEPTED_EVENT = "dossier.accepted";
export const MAX_LISTED = 10;
const MAX_PATH_BYTES = 120;

const clean = (redact: (t: string) => string, text: string): string => {
  const out = redact(sanitize(text));
  return Buffer.from(out, "utf8").subarray(0, MAX_PATH_BYTES).toString("utf8").replace(/\uFFFD+$/u, "");
};
const listed = (redact: (t: string) => string, paths: readonly string[]): string[] => paths.slice(0, MAX_LISTED).map((p) => clean(redact, p));

/** The paths of a difference, bounded and cleaned, and how many are not listed. */
export function describeDiff(redact: (t: string) => string, f: DossierDiff): { changed: string[]; added: string[]; removed: string[]; more: number } {
  const more = [f.changed, f.added, f.removed].reduce((n, l) => n + Math.max(0, l.length - MAX_LISTED), 0);
  return { changed: listed(redact, f.changed), added: listed(redact, f.added), removed: listed(redact, f.removed), more };
}

const manifestOf = (p: unknown): Manifest | undefined => {
  if (typeof p !== "object" || p === null || !("files" in p) || typeof p.files !== "object" || p.files === null) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.files)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }
  return out;
};
const runIdOf = (p: unknown): number | undefined => (typeof p === "object" && p !== null && "runId" in p && typeof p.runId === "number" ? p.runId : undefined);

/**
 * A run whose expected state is stored and whose comparison was never made (the process died while the agent ran): compare now, and store
 * the answer as `dossier.checked` with `recovered: true`. It must run BEFORE the engine writes anything of that run (the crash handoff is
 * such a write), so any difference is foreign. The caller holds the proof that nobody works on the task. A second call finds the
 * comparison made and does nothing. A dossier that cannot be read is a difference.
 */
export async function compareStoredExpectation(store: Pick<Store, "listEvents" | "appendEvent">, d: Dossier, redact: (t: string) => string): Promise<void> {
  const events = store.listEvents(d.taskId);
  const expected = events.filter((e) => e.type === EXPECTED_EVENT).at(-1);
  const runId = runIdOf(expected?.payload);
  const files = manifestOf(expected?.payload);
  if (expected === undefined || runId === undefined || files === undefined) return;
  if (events.some((e) => e.type === CHECKED_EVENT && runIdOf(e.payload) === runId)) return;
  const label = "recovery";
  try {
    const f = diffSnapshots({ checksum: "", files }, await snapshotDossierAsync(d));
    const intact = f.changed.length + f.added.length + f.removed.length === 0;
    store.appendEvent({ taskId: d.taskId, runId, type: CHECKED_EVENT, payload: { runId, label, intact, recovered: true, ...(intact ? {} : describeDiff(redact, f)) } });
  } catch (e) {
    if (!(e instanceof DossierError)) throw e;
    store.appendEvent({ taskId: d.taskId, runId, type: CHECKED_EVENT, payload: { runId, label, intact: false, recovered: true, why: `the dossier cannot be read (${e.code})` } });
  }
}

const isChecked = (e: StoreEvent): boolean => e.type === CHECKED_EVENT;
const intactOf = (e: StoreEvent): boolean => typeof e.payload === "object" && e.payload !== null && "intact" in e.payload && e.payload.intact === true;

/** The last comparison that found a difference and that no person has accepted since (and no later run has found intact). */
export function pendingDifference(events: readonly StoreEvent[]): StoreEvent | undefined {
  let pending: StoreEvent | undefined;
  for (const e of events) {
    if (isChecked(e)) pending = intactOf(e) ? undefined : e;
    else if (e.type === ACCEPTED_EVENT) pending = undefined;
  }
  return pending;
}

/** The manifest that a person accepted, when that is the latest thing known about the dossier (no run has been started since). */
export function acceptedManifest(events: readonly StoreEvent[]): Manifest | undefined {
  const state = events.filter((e) => e.type === EXPECTED_EVENT || e.type === CHECKED_EVENT || e.type === ACCEPTED_EVENT).at(-1);
  return state?.type === ACCEPTED_EVENT ? manifestOf(state.payload) : undefined;
}

export type Acceptance = { pending: false } | { pending: true; equalsExpected: boolean; checksum: string; listed: ReturnType<typeof describeDiff> };

/**
 * The act of a person (`kiln resume <task>`, the caller holds the task lock): take a fresh snapshot, say how it differs from the last
 * expected state, and store it as the state that the recovery and the next run compare with. The engine itself never calls this.
 * A dossier that cannot be read is refused (the error is thrown), never accepted.
 */
export async function acceptDossier(store: Pick<Store, "listEvents" | "appendEvent">, d: Dossier, redact: (t: string) => string): Promise<Acceptance> {
  const events = store.listEvents(d.taskId);
  const pending = pendingDifference(events);
  const runId = runIdOf(pending?.payload);
  const expected = events.filter((e) => e.type === EXPECTED_EVENT && runIdOf(e.payload) === runId).at(-1);
  const files = manifestOf(expected?.payload);
  if (pending === undefined || runId === undefined) return { pending: false };
  const now = await snapshotDossierAsync(d);
  const f = diffSnapshots({ checksum: "", files: files ?? now.files }, now); // no expected state stored (a dossier unreadable before the spawn): nothing to list
  const equalsExpected = files !== undefined && f.changed.length + f.added.length + f.removed.length === 0;
  store.appendEvent({ taskId: d.taskId, runId, type: ACCEPTED_EVENT, payload: { runId, checksum: now.checksum, files: now.files, equalsExpected } });
  return { pending: true, equalsExpected, checksum: now.checksum, listed: describeDiff(redact, f) };
}
