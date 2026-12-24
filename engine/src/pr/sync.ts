import { PrError } from "./errors.ts";
import { assertTaskBranch } from "./client.ts";
import type { PrClient, PullRequest } from "./client.ts";
import { isSha } from "./shapes.ts";

/** States where the PR-sync has nothing to find: the task has not been claimed, or its PR is already settled. */
const NO_BRANCH_YET: ReadonlySet<string> = new Set(["INTAKE", "NEEDS_CLARIFICATION"]);
const SETTLED: ReadonlySet<string> = new Set(["MERGED", "LEARNING", "DONE", "REVERTED"]);
export const MAX_BUILT_ON = 100;

export type SyncTask = {
  /** The task state as the state module holds it (frozen contract values). */
  state: string;
  branch: string;
  /** The head SHA the engine pushed last. Undefined before the first push: then nothing can be foreign. */
  lastPushedSha: string | undefined;
  /** The head SHA the accepted verdict covers; undefined while there is none. Required, so a caller says so on purpose. */
  verifiedSha: string | undefined;
  /** A newer version of the task exists and this one is CANCELLED: a manual merge of its PR is still recorded. */
  superseded: boolean;
  /** The engine recorded that it closed this PR itself (cancel). Its own close is not a person's. */
  engineClosed: boolean;
  /** Merge SHAs of older versions of the same task that are in effect on base (not reverted), from the store. */
  builtOn: readonly string[];
  /** A foreign head that was already reported: reporting it again every tick would be noise. */
  reportedForeignSha?: string | undefined;
};

export type ForeignPush = { headSha: string; lastPushedSha: string };

export type TaskMergedEvent = {
  type: "task.merged";
  payload: { mergeSha: string; prHeadSha: string; builtOn: string[]; by: "engine" | "human"; superseded?: true };
};

/**
 * What the caller applies. This module decides and returns data; it never writes a state.
 * The `transition.event` names are proposals for the table of spec 4.2 (kebab-case).
 */
export type SyncDecision =
  | { kind: "none"; pr?: PullRequest }
  | { kind: "merged"; pr: PullRequest; event: TaskMergedEvent; to: "MERGED" | "CANCELLED"; stopRun: true; foreignPush?: ForeignPush }
  | { kind: "closed"; pr: PullRequest; transition: { event: "pr-closed-by-human"; to: "CANCELLED"; reason: "pr_closed" }; stopRun: true }
  | { kind: "foreign-push"; pr?: PullRequest; foreignPush: ForeignPush; transition: { event: "foreign-push"; to: "BLOCKED"; reason: "foreign_push"; failure_class: "policy" } }
  /** The open PR is at a head the verdict does not cover, and the engine itself pushed it: the verdict is stale. Not a transition: the caller must not mark it ready or merge it. */
  | { kind: "head-diverged"; pr: PullRequest; headSha: string; verifiedSha: string };

export type SyncInput = {
  /** Its `engineLogins` decide `by`: a merge by one of them is `by: "engine"`. */
  client: PrClient;
  task: SyncTask;
};

function checkTask(t: SyncTask): void {
  assertTaskBranch(t.branch);
  if (t.lastPushedSha !== undefined && !isSha(t.lastPushedSha)) throw new PrError("BAD_ARGUMENT", "lastPushedSha is not a full SHA");
  if (t.verifiedSha !== undefined && !isSha(t.verifiedSha)) throw new PrError("BAD_ARGUMENT", "verifiedSha is not a full SHA");
  if (t.builtOn.length > MAX_BUILT_ON || !t.builtOn.every(isSha)) throw new PrError("BAD_ARGUMENT", "builtOn must hold at most 100 full SHAs");
}

function foreign(task: SyncTask, headSha: string): ForeignPush | undefined {
  if (task.lastPushedSha === undefined || headSha === task.lastPushedSha || headSha === task.reportedForeignSha) return undefined;
  return { headSha, lastPushedSha: task.lastPushedSha };
}

async function merged(input: SyncInput, listed: PullRequest): Promise<SyncDecision> {
  const { task } = input;
  const isCancelled = task.state === "CANCELLED";
  // A cancelled task counts only when a newer version took its place; a settled one has its merge already.
  if (SETTLED.has(task.state) || (isCancelled && !task.superseded)) return { kind: "none", pr: listed };
  // Only a merge into the project's base branch is the task's merge, whoever opened the PR (spec 4.2): a person's PR from the task branch into another branch is not.
  if (listed.baseRef !== input.client.baseBranch) return { kind: "none", pr: listed };
  // The list has no `merged_by`: the single read has it and is the fresher answer.
  const pr = await input.client.read(listed.number);
  if (!pr.merged || pr.mergeSha === null) throw new PrError("BAD_ANSWER", "GitHub answer: a merged pull request without a merge commit");
  const by = pr.mergedBy !== null && input.client.engineLogins.includes(pr.mergedBy) ? "engine" : "human";
  const payload: TaskMergedEvent["payload"] = { mergeSha: pr.mergeSha, prHeadSha: pr.headSha, builtOn: [...task.builtOn], by };
  if (isCancelled) payload.superseded = true;
  const fp = foreign(task, pr.headSha);
  return { kind: "merged", pr, event: { type: "task.merged", payload }, to: isCancelled ? "CANCELLED" : "MERGED", stopRun: true, ...(fp === undefined ? {} : { foreignPush: fp }) };
}

/**
 * Compares the PR of the task branch with the task (spec 4.2). Precedence: a merge, then a close, then a foreign push.
 * - merged by anyone: `task.merged` for any state before MERGED (BLOCKED too); a superseded version stays CANCELLED
 *   and its event carries `superseded: true`. `by` is "engine" only when the merger is one of `engineLogins`.
 * - closed without a merge: CANCELLED, unless the engine closed it (`engineClosed`).
 * - open and its head differs from the last pushed SHA: a foreign push (BLOCKED).
 * Window in which a foreign push is NOT seen: between two calls, and a push by the engine that is not yet recorded
 * as `lastPushedSha` looks foreign: the engine records the SHA before it pushes (the caller's duty, #29/#27).
 * A PR closed by the engine and not yet recorded as `engineClosed` looks like a person's close for the same reason.
 */
export async function syncPr(input: SyncInput): Promise<SyncDecision> {
  const { client, task } = input;
  checkTask(task);
  if (NO_BRANCH_YET.has(task.state)) return { kind: "none" };
  const found = await client.listByBranch(task.branch);
  if (found.length > 1) throw new PrError("AMBIGUOUS_PR", `${found.length} pull requests carry the task branch`);
  const pr = found[0];
  if (pr === undefined) {
    // No PR yet (or none ever): the branch itself can still have been pushed to by a person.
    if (SETTLED.has(task.state) || task.state === "CANCELLED") return { kind: "none" };
    const head = await client.branchHead(task.branch);
    const fp = head === undefined ? undefined : foreign(task, head);
    return fp === undefined ? { kind: "none" } : foreignDecision(fp);
  }
  if (pr.merged) return merged(input, pr);
  if (SETTLED.has(task.state) || task.state === "CANCELLED") return { kind: "none", pr };
  if (pr.state === "closed") {
    return task.engineClosed ? { kind: "none", pr } : { kind: "closed", pr, transition: { event: "pr-closed-by-human", to: "CANCELLED", reason: "pr_closed" }, stopRun: true };
  }
  const fp = foreign(task, pr.headSha);
  if (fp !== undefined) return { ...foreignDecision(fp), pr };
  if (task.verifiedSha !== undefined && pr.headSha !== task.verifiedSha) return { kind: "head-diverged", pr, headSha: pr.headSha, verifiedSha: task.verifiedSha };
  return { kind: "none", pr };
}

function foreignDecision(fp: ForeignPush): SyncDecision {
  return { kind: "foreign-push", foreignPush: fp, transition: { event: "foreign-push", to: "BLOCKED", reason: "foreign_push", failure_class: "policy" } };
}
