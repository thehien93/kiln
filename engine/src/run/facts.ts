import { parseTrailers, readCommit } from "../checkpoint/index.ts";
import type { VerifyResult } from "../contract/index.ts";
import type { CheckpointFacts } from "../dossier/index.ts";
import { changedPaths, runGit } from "../git/index.ts";
import type { Store } from "../store/index.ts";

export const VERIFIED_EVENT = "run.verified";

export type VerifiedPayload = {
  sha: string;
  passed: boolean;
  stage: string;
  reason: string;
  /** The grader killed `verify` at the stage timeout (spec 4.2 row `verify-timeout`). */
  timedOut?: boolean;
  /** The validated verify result when there is one (valid evidence, or the engine-written failing result). */
  result: VerifyResult | null;
};

/** Latest verify outcome per commit, from the store's events (append-only). */
export function verifiedBySha(store: Pick<Store, "listEvents">, taskId: string): Map<string, VerifiedPayload> {
  const out = new Map<string, VerifiedPayload>();
  for (const e of store.listEvents(taskId)) if (e.type === VERIFIED_EVENT) out.set((e.payload as VerifiedPayload).sha, e.payload as VerifiedPayload);
  return out;
}

/** The newest recorded verify result that failed, for the brief (spec 5.3 item 5). Null when the last one passed. */
export function lastFailedVerify(store: Pick<Store, "listEvents">, taskId: string): VerifyResult | null {
  const all = store.listEvents(taskId).filter((e) => e.type === VERIFIED_EVENT).map((e) => e.payload as VerifiedPayload);
  const last = all.at(-1);
  return last !== undefined && !last.passed ? last.result : null;
}

/** Commits on the task branch after the base, oldest first. The branch may not exist yet. */
async function branchCommits(gitDir: string, base: string, head: string): Promise<string[]> {
  if (head === base) return [];
  const r = await runGit(["rev-list", "--reverse", "--first-parent", `${base}..${head}`], { gitDir });
  return r.stdout.toString("utf8").split("\n").filter((l) => l !== "");
}

/**
 * The facts `computeProgress` needs, measured here: trailers of each checkpoint commit, whether it changed a
 * file against its parent, and the verify outcome recorded for exactly that commit.
 */
export async function checkpointFacts(
  gitDir: string, store: Pick<Store, "listEvents">, taskId: string, base: string, head: string,
): Promise<CheckpointFacts[]> {
  const verified = verifiedBySha(store, taskId);
  const facts: CheckpointFacts[] = [];
  for (const sha of await branchCommits(gitDir, base, head)) {
    const c = await readCommit(gitDir, sha);
    const t = parseTrailers(c.message);
    const parent = c.parents[0];
    if (t === undefined || parent === undefined) continue;
    const v = verified.get(sha);
    facts.push({
      sha, run_id: t.run, declared_steps: t.steps, has_diff: (await changedPaths(gitDir, parent, sha)).length > 0,
      verify: v === undefined || v.result === null ? null : { sha, result: v.result },
    });
  }
  return facts;
}

/** The tip of `ref` in engine.git, or null when the task has no branch yet. */
export async function refTip(gitDir: string, ref: string): Promise<string | null> {
  const r = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { gitDir, okExitCodes: [1] });
  return r.exitCode === 0 ? r.stdout.toString("utf8").trim() : null;
}
