import { DossierError, diffSnapshots, healJournal, snapshotDossier, sweepTempFiles, watchWrites } from "../dossier/index.ts";
import type { DossierDiff, DossierSnapshot } from "../dossier/index.ts";
import { RunAborted } from "./abort.ts";
import { cleanFor, joinClean, say, word } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { DossierTampered } from "./dossier-tampered.ts";
import { writeEvent } from "./state.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

/** The snapshot of the dossier before an agent run (the expected state: a process that dies in between is compared by the recovery). */
export const EXPECTED_EVENT = "dossier.expected";
/** The comparison was made (also the proof that the engine had not written yet): `intact`, or the paths that differ. */
export const CHECKED_EVENT = "dossier.checked";
export const HEALED_EVENT = "dossier.healed";
const MAX_LISTED = 10;
const MAX_PATH_BYTES = 120;

type Listed = { changed: CleanText[]; added: CleanText[]; removed: CleanText[]; more: number };
type Look = { diff: DossierDiff } | { unreadable: CleanText };

const bounded = (d: Pick<RunDeps, "agentEnv">, paths: readonly string[]): CleanText[] => paths.slice(0, MAX_LISTED).map((p) => cleanFor(d, p, MAX_PATH_BYTES, true));
const listed = (d: Pick<RunDeps, "agentEnv">, f: DossierDiff): Listed => ({
  changed: bounded(d, f.changed), added: bounded(d, f.added), removed: bounded(d, f.removed),
  more: Math.max(0, f.changed.length - MAX_LISTED) + Math.max(0, f.added.length - MAX_LISTED) + Math.max(0, f.removed.length - MAX_LISTED),
});

/** Fail closed: a dossier that cannot be read (a link in place of the folder, a bad entry, too many paths, an I/O error) is a difference. */
function look(d: RunDeps, expected: DossierSnapshot, exempt: ReadonlySet<string>): Look {
  let now: DossierSnapshot;
  try {
    now = snapshotDossier(d.dossier);
  } catch (e) {
    return { unreadable: e instanceof DossierError ? cleanFor(d, `the dossier cannot be read (${e.code})`, 200, true) : say`the dossier cannot be read` };
  }
  const diff = diffSnapshots(expected, now);
  const keep = (p: string): boolean => !exempt.has(p);
  return { diff: { changed: diff.changed.filter(keep), added: diff.added.filter(keep), removed: diff.removed.filter(keep) } };
}

const empty = (f: DossierDiff): boolean => f.changed.length + f.added.length + f.removed.length === 0;

function describe(d: RunDeps, l: Look): CleanText | undefined {
  if ("unreadable" in l) return l.unreadable;
  if (empty(l.diff)) return undefined;
  const g = listed(d, l.diff);
  const part = (name: string, items: CleanText[]): CleanText[] => (items.length === 0 ? [] : [say`${word(name)}: ${joinClean(items, say`, `)}`]);
  const more = g.more === 0 ? say`` : say` (and ${g.more} more)`;
  return say`${joinClean([...part("changed", g.changed), ...part("added", g.added), ...part("removed", g.removed)], say`; `)}${more}`;
}

const record = (d: RunDeps, runId: number, label: string, l: Look, why: CleanText | undefined, extra: Record<string, unknown> = {}): void => {
  const detail = "diff" in l ? listed(d, l.diff) : {};
  writeEvent(d, { taskId: d.cfg.task.task_id, runId, type: CHECKED_EVENT, payload: { runId, label, intact: why === undefined, ...(why === undefined ? {} : { why }), ...detail, ...extra } });
};

/**
 * The ONE place every agent run goes through (implement, plan, oops: `runAgent`; evaluate and contract review: the evaluator port).
 * Before the spawn the dossier of THIS task is snapshotted and the snapshot is stored as an event (so a process that dies in between is
 * compared by the recovery, `checkOpenRuns`). When the agent has ended the dossier is compared, BEFORE the engine writes anything of that
 * run. A difference ends the run as a policy failure (`DossierTampered`): no retry, a person looks. What this process itself wrote
 * meanwhile (`watchWrites`) is no difference. A stop by the scheduler (`RunAborted`) writes nothing: the recovery compares.
 */
export async function aroundAgentRun<T>(d: RunDeps, run: { runId: number; label: string }, fn: () => Promise<T>): Promise<T> {
  let before: DossierSnapshot;
  try {
    before = snapshotDossier(d.dossier);
  } catch (e) {
    const why = e instanceof DossierError ? cleanFor(d, `the dossier cannot be read before the run (${e.code})`, 200, true) : say`the dossier cannot be read before the run`;
    record(d, run.runId, run.label, { unreadable: why }, why);
    throw new DossierTampered(why);
  }
  writeEvent(d, { taskId: d.cfg.task.task_id, runId: run.runId, type: EXPECTED_EVENT, payload: { runId: run.runId, label: run.label, checksum: before.checksum, files: before.files } });
  const stop = watchWrites(d.dossier.root);
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await fn() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const own = stop();
  const settle = (): T => {
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };
  if (d.signal?.aborted === true || (!outcome.ok && outcome.error instanceof RunAborted)) return settle();
  const l = look(d, before, own);
  const why = describe(d, l);
  record(d, run.runId, run.label, l, why);
  if (why !== undefined) throw new DossierTampered(`the dossier changed during run ${run.label}: ${why}`);
  return settle();
}

const filesOf = (p: unknown): Record<string, string> | undefined => {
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
 * The recovery of a task (called where the process holds the task's lease or lock: nobody else works on it, as for the other repairs):
 * 1. a run whose expected state is stored and whose comparison was never made (the process died between): compare now, the engine had
 *    not written anything yet, so any difference is foreign; 2. heal the journal; 3. sweep temp files. Under the same proof the last two
 *    can take every temp file, not only the old ones. Both are idempotent: the second pass finds nothing and writes nothing.
 */
export function recoverDossier(d: RunDeps): TaskEnd | undefined {
  const id = d.cfg.task.task_id;
  const events = d.store.listEvents(id);
  const expected = events.filter((e) => e.type === EXPECTED_EVENT).at(-1);
  const runId = runIdOf(expected?.payload);
  const files = filesOf(expected?.payload);
  if (expected !== undefined && runId !== undefined && files !== undefined && !events.some((e) => e.type === CHECKED_EVENT && runIdOf(e.payload) === runId)) {
    const l = look(d, { checksum: "", files }, new Set());
    const why = describe(d, l);
    record(d, runId, "recovery", l, why, { recovered: true });
    if (why !== undefined) return { status: "blocked", reason: "policy", detail: say`the dossier was changed during a run that a crash cut short (${why}): a person must look` };
  }
  try {
    const journal = healJournal(d.dossier);
    const swept = sweepTempFiles(d.dossier, 0);
    if (journal > 0 || swept.length > 0) writeEvent(d, { taskId: id, type: HEALED_EVENT, payload: { journal, swept: bounded(d, swept) } });
  } catch (e) {
    if (!(e instanceof DossierError)) throw e;
    return { status: "blocked", reason: "policy", detail: say`the dossier cannot be repaired (${word(e.code)}): a person must look` };
  }
  return undefined;
}
