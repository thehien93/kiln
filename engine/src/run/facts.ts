import { parseTrailers, readCommit } from "../checkpoint/index.ts";
import type { VerifyResult } from "../contract/index.ts";
import type { CheckpointFacts } from "../dossier/index.ts";
import { changedPaths, runGit } from "../git/index.ts";
import { eventsInForce } from "../state/index.ts";
import type { Store } from "../store/index.ts";
import type { GradingPayload } from "./grading-payload.ts";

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
  /** How the head was graded. An event without it did not come from `verifyGraded` and counts for nothing (spec 2, P10). */
  grading: GradingPayload;
};

function isGradedPayload(p: unknown): p is VerifiedPayload {
  if (typeof p !== "object" || p === null || !("grading" in p)) return false;
  const g = p.grading;
  return typeof g === "object" && g !== null && "base" in g && typeof g.base === "string";
}

/** True when this event payload is a verdict of `verifyGraded` against exactly this base. */
export const isGradedAt = (p: unknown, base: string): boolean => isGradedPayload(p) && p.grading.base === base;

/**
 * Latest verify outcome per commit, from the store's events (append-only). Only a verdict that `verifyGraded` made counts. `base` is the base the
 * verdict must have been graded against (the task's base, `cfg.baseSha`), or `"any"` for the progress of earlier checkpoints, which a moved base
 * does not undo: only the gates (VERIFYING, the evaluator) need the current base.
 */
export function verifiedBySha(store: Pick<Store, "listEvents">, taskId: string, base: string | "any"): Map<string, VerifiedPayload> {
  const out = new Map<string, VerifiedPayload>();
  // A gate (`base` given) counts only what was recorded after a person's head was taken in; the progress of earlier checkpoints (`"any"`) is a fact about commits and stays.
  for (const e of base === "any" ? store.listEvents(taskId) : eventsInForce(store.listEvents(taskId))) {
    if (e.type !== VERIFIED_EVENT || !isGradedPayload(e.payload)) continue;
    if (base === "any" || e.payload.grading.base === base) out.set(e.payload.sha, e.payload);
  }
  return out;
}

/** The newest recorded verify result that failed, for the brief (spec 5.3 item 5). Null when the last one passed. */
export function lastFailedVerify(store: Pick<Store, "listEvents">, taskId: string): VerifyResult | null {
  const all = eventsInForce(store.listEvents(taskId)).flatMap((e) => (e.type === VERIFIED_EVENT && isGradedPayload(e.payload) ? [e.payload] : []));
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
  const verified = verifiedBySha(store, taskId, "any");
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

/** The grading record of the newest graded verdict for `head` against `base`, to hand to the PR body: what the PR says about the grader comes from here and from nowhere else. */
export function gradingOfHead(store: Pick<Store, "listEvents">, taskId: string, base: string, head: string): GradingPayload | undefined {
  return verifiedBySha(store, taskId, base).get(head)?.grading;
}

/** The newest graded verdict of this task against `base`, whatever its head. */
export function lastGraded(store: Pick<Store, "listEvents">, taskId: string, base: string): VerifiedPayload | undefined {
  return eventsInForce(store.listEvents(taskId)).flatMap((e) => (e.type === VERIFIED_EVENT && isGradedPayload(e.payload) && e.payload.grading.base === base ? [e.payload] : [])).at(-1);
}
