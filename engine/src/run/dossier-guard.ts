import { DossierError, diffSnapshots, snapshotDossierAsync, watchWrites } from "../dossier/index.ts";
import type { Dossier, DossierDiff, DossierSnapshot, Manifest } from "../dossier/index.ts";
import { CHECKED_EVENT, EXPECTED_EVENT, MAX_LISTED } from "../checkpoint/index.ts";
import { RunAborted } from "./abort.ts";
import { cleanFor, joinClean, say, word } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { makeProof } from "./dossier-proof.ts";
import type { Proof } from "./dossier-proof.ts";
import { DossierTampered } from "./dossier-tampered.ts";
import { writeEvent } from "./state.ts";
import type { RunDeps } from "./types.ts";

export { CHECKED_EVENT, EXPECTED_EVENT };
const MAX_PATH_BYTES = 120;

type Listed = { changed: CleanText[]; added: CleanText[]; removed: CleanText[]; more: number };
export type Look = { diff: DossierDiff } | { unreadable: CleanText };

export const bounded = (d: Pick<RunDeps, "agentEnv">, paths: readonly string[]): CleanText[] => paths.slice(0, MAX_LISTED).map((p) => cleanFor(d, p, MAX_PATH_BYTES, true));
const listed = (d: Pick<RunDeps, "agentEnv">, f: DossierDiff): Listed => ({
  changed: bounded(d, f.changed), added: bounded(d, f.added), removed: bounded(d, f.removed),
  more: Math.max(0, f.changed.length - MAX_LISTED) + Math.max(0, f.added.length - MAX_LISTED) + Math.max(0, f.removed.length - MAX_LISTED),
});

/** Fail closed: a dossier that cannot be read (a link in place of the folder, a bad entry, too many paths, an I/O error) is a difference. */
async function look(d: RunDeps, expected: { files: Manifest }, exempt: ReadonlySet<string>): Promise<{ look: Look; now?: DossierSnapshot }> {
  let now: DossierSnapshot;
  try {
    now = await snapshotDossierAsync(d.dossier);
  } catch (e) {
    return { look: { unreadable: e instanceof DossierError ? cleanFor(d, `the dossier cannot be read (${e.code})`, 200, true) : say`the dossier cannot be read` } };
  }
  const diff = diffSnapshots({ checksum: "", files: expected.files }, now);
  const keep = (p: string): boolean => !exempt.has(p);
  return { look: { diff: { changed: diff.changed.filter(keep), added: diff.added.filter(keep), removed: diff.removed.filter(keep) } }, now };
}

const empty = (f: DossierDiff): boolean => f.changed.length + f.added.length + f.removed.length === 0;

export function describe(d: RunDeps, l: Look): CleanText | undefined {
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
 * What the engine knows about the dossier of this task between two runs of this process: the manifest at the last intact comparison and
 * the paths this process wrote since (`watchWrites`). A foreign write in between shows at the next snapshot, except on a path that the
 * engine wrote too, and except across a restart (named in docs/dossier-check.md).
 */
type Baseline = { files: Manifest; written: () => ReadonlySet<string> };
const baselines = new WeakMap<Dossier, Baseline>();

/** At the start of a process: after a person accepted the dossier, the first run compares with the accepted state, minus what this process writes (and `swept`, what it removed). */
export function seedBaseline(d: RunDeps, files: Manifest, swept: readonly string[]): void {
  const written = watchWrites(d.dossier.root);
  baselines.set(d.dossier, { files, written: () => new Set([...written(), ...swept]) });
}

/**
 * The ONE place every agent run goes through (implement, plan, oops: `runAgent`; evaluate and contract review: the evaluator port).
 * Before the spawn the dossier of THIS task is snapshotted (asynchronously: the lease renewal runs meanwhile); it must equal the state
 * after the last run plus the engine's own writes, so a write between two runs is seen. The snapshot is stored as an event (a process
 * that dies in between is compared by the recovery). When the agent has ended the dossier is compared, BEFORE the engine writes
 * anything of that run. A difference ends the run as a policy failure (`DossierTampered`): no retry, a person looks (`kiln resume`).
 * What this process itself wrote meanwhile (`watchWrites`) is no difference. A stop by the scheduler (`RunAborted`) writes nothing.
 */
export async function aroundAgentRun<T>(d: RunDeps, run: { runId: number; label: string }, fn: (proof: Proof) => Promise<T>): Promise<T> {
  const before = await snapshotBefore(d, run);
  writeEvent(d, { taskId: d.cfg.task.task_id, runId: run.runId, type: EXPECTED_EVENT, payload: { runId: run.runId, label: run.label, checksum: before.checksum, files: before.files } });
  const stop = watchWrites(d.dossier.root);
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await fn(makeProof(run.runId)) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const own = stop();
  const settle = (): T => {
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };
  if (d.signal?.aborted === true || (!outcome.ok && outcome.error instanceof RunAborted)) return settle();
  const seen = await look(d, before, own);
  const why = describe(d, seen.look);
  record(d, run.runId, run.label, seen.look, why);
  if (why !== undefined) throw new DossierTampered(`the dossier changed during run ${run.label}: ${why}`);
  if (seen.now !== undefined) baselines.set(d.dossier, { files: seen.now.files, written: watchWrites(d.dossier.root) });
  return settle();
}

async function snapshotBefore(d: RunDeps, run: { runId: number; label: string }): Promise<DossierSnapshot> {
  const prev = baselines.get(d.dossier);
  baselines.delete(d.dossier);
  const written = prev?.written();
  let before: DossierSnapshot;
  try {
    before = await snapshotDossierAsync(d.dossier);
  } catch (e) {
    const hint = e instanceof DossierError && e.code === "too_large" ? " Remove old evidence from the evidence folder of the dossier, then run `kiln resume <task.yaml>`." : "";
    const why = e instanceof DossierError ? cleanFor(d, `the dossier cannot be read before the run (${e.code}).${hint}`, 300, true) : say`the dossier cannot be read before the run`;
    record(d, run.runId, run.label, { unreadable: why }, why);
    throw new DossierTampered(why);
  }
  if (prev === undefined || written === undefined) return before;
  const f = diffSnapshots({ checksum: "", files: prev.files }, before);
  const keep = (p: string): boolean => !written.has(p);
  const between: DossierDiff = { changed: f.changed.filter(keep), added: f.added.filter(keep), removed: f.removed.filter(keep) };
  const why = describe(d, { diff: between });
  if (why === undefined) return before;
  writeEvent(d, { taskId: d.cfg.task.task_id, runId: run.runId, type: EXPECTED_EVENT, payload: { runId: run.runId, label: run.label, checksum: "", files: prev.files } });
  record(d, run.runId, run.label, { diff: between }, why, { between: true });
  throw new DossierTampered(`the dossier changed between two runs, before run ${run.label}: ${why}`);
}
