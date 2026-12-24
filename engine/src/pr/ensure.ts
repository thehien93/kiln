import { PrError } from "./errors.ts";
import { assertTaskBranch } from "./client.ts";
import type { PrClient, PullRequest } from "./client.ts";
import { isSha } from "./shapes.ts";

/** The branch of a task version (spec 4.3): `kiln/<task_id>`, and `kiln/<task_id>-vN` from version 2. */
export function taskBranch(taskId: string): string {
  const m = /^(.+?)(?:@v([0-9]+))?$/.exec(taskId);
  const id = m?.[1];
  if (id === undefined) throw new PrError("BAD_ARGUMENT", "bad task id");
  const version = m?.[2] === undefined ? 1 : Number(m[2]);
  if (!Number.isSafeInteger(version) || version < 1) throw new PrError("BAD_ARGUMENT", "bad task version");
  return assertTaskBranch(version >= 2 ? `kiln/${id}-v${version}` : `kiln/${id}`);
}

export type EnsureInput = {
  client: PrClient;
  branch: string;
  /** The base branch the PR targets. */
  base: string;
  title: string;
  body: string;
  /** The head SHA that the accepted verdict covers. A PR is announced only when GitHub shows exactly this head. */
  verifiedSha: string;
};

/**
 * - opened: an open PR whose head is the verified SHA. `created` is false when one was found, also after a crash
 *   between create and the store write. `event` is the `pr.opened` event (frozen contract); it is returned every
 *   time, because a crash may have come before the store write: the writer keeps one event per PR number.
 * - head-not-pushed: the branch does not exist on GitHub, or the PR was just created for a head that is not the verified one.
 * - head-diverged: the branch (or the open PR) is at another SHA than the verified one. No `pr.opened`, ever.
 * - settled: a PR exists and is closed or merged. The caller reads it (syncPr) and decides.
 */
export type EnsureResult =
  | { kind: "opened"; pr: PullRequest; created: boolean; event: { type: "pr.opened"; payload: { number: number; url: string; headSha: string } } }
  | { kind: "head-not-pushed"; verifiedSha: string }
  | { kind: "head-diverged"; pr?: PullRequest; headSha: string; verifiedSha: string }
  | { kind: "settled"; pr: PullRequest };

// Two calls for the same repository and branch in this process share one run. Another process is stopped by GitHub itself
// (a second open PR for the same head and base is a 422), and that answer is handled below like a lost one.
const inflight = new Map<string, Promise<EnsureResult>>();

function pick(found: readonly PullRequest[]): PullRequest | undefined {
  if (found.length > 1) throw new PrError("AMBIGUOUS_PR", `${found.length} pull requests carry the task branch`);
  return found[0];
}

function judge(pr: PullRequest, created: boolean, verifiedSha: string): EnsureResult {
  if (pr.state !== "open") return { kind: "settled", pr };
  if (pr.headSha !== verifiedSha) return { kind: "head-diverged", pr, headSha: pr.headSha, verifiedSha };
  return { kind: "opened", pr, created, event: { type: "pr.opened", payload: { number: pr.number, url: pr.url, headSha: pr.headSha } } };
}

async function run(input: EnsureInput): Promise<EnsureResult> {
  const { client, branch, verifiedSha } = input;
  const existing = pick(await client.listByBranch(branch));
  if (existing !== undefined) return judge(existing, false, verifiedSha);
  const head = await client.branchHead(branch);
  if (head === undefined) return { kind: "head-not-pushed", verifiedSha };
  if (head !== verifiedSha) return { kind: "head-diverged", headSha: head, verifiedSha };
  try {
    return judge(await client.createDraft({ branch, base: input.base, title: input.title, body: input.body }), true, verifiedSha);
  } catch (e) {
    const lost = e instanceof PrError && e.code === "OUTCOME_UNKNOWN";
    const duplicate = e instanceof PrError && e.code === "GITHUB_REFUSED" && e.status === 422;
    if (!lost && !duplicate) throw e;
    // The create may have worked, or another process created it: read before anything else. No second create from here.
    const after = pick(await client.listByBranch(branch));
    if (after !== undefined) return judge(after, false, verifiedSha);
    throw e;
  }
}

/**
 * Finds the PR of the task branch in the engine's own repository, in any state, or creates a draft one.
 * It never makes a second PR: a found PR (open, closed or merged) is returned as it is and the caller decides what
 * its state means; a create whose answer was lost is followed by a list, and when the list is empty the error
 * is raised (infra), so the next tick lists first again. GitHub's list can lag behind a create; that case ends in
 * GitHub's own 422 on the next create, which lists again.
 */
export function ensureDraftPr(input: EnsureInput): Promise<EnsureResult> {
  assertTaskBranch(input.branch);
  if (!isSha(input.verifiedSha)) throw new PrError("BAD_ARGUMENT", "verifiedSha is not a full SHA");
  const key = `${input.client.repo}\n${input.branch}\n${input.verifiedSha}`;
  const running = inflight.get(key);
  if (running !== undefined) return running;
  const p = run(input).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
