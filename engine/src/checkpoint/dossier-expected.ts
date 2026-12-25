import { DossierError, diffSnapshots, snapshotDossier } from "../dossier/index.ts";
import type { Dossier, DossierDiff, Manifest } from "../dossier/index.ts";
import { sanitize } from "../context/fence.ts";
import type { Store } from "../store/index.ts";

/** The dossier of a task as the engine left it before an agent run (run/dossier-guard.ts stores it), and the comparison made after. */
export const EXPECTED_EVENT = "dossier.expected";
export const CHECKED_EVENT = "dossier.checked";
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
export function compareStoredExpectation(store: Pick<Store, "listEvents" | "appendEvent">, d: Dossier, redact: (t: string) => string): void {
  const events = store.listEvents(d.taskId);
  const expected = events.filter((e) => e.type === EXPECTED_EVENT).at(-1);
  const runId = runIdOf(expected?.payload);
  const files = manifestOf(expected?.payload);
  if (expected === undefined || runId === undefined || files === undefined) return;
  if (events.some((e) => e.type === CHECKED_EVENT && runIdOf(e.payload) === runId)) return;
  const label = "recovery";
  try {
    const f = diffSnapshots({ checksum: "", files }, snapshotDossier(d));
    const intact = f.changed.length + f.added.length + f.removed.length === 0;
    store.appendEvent({ taskId: d.taskId, runId, type: CHECKED_EVENT, payload: { runId, label, intact, recovered: true, ...(intact ? {} : describeDiff(redact, f)) } });
  } catch (e) {
    if (!(e instanceof DossierError)) throw e;
    store.appendEvent({ taskId: d.taskId, runId, type: CHECKED_EVENT, payload: { runId, label, intact: false, recovered: true, why: `the dossier cannot be read (${e.code})` } });
  }
}
