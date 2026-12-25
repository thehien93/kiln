import { readFileSync } from "node:fs";
import { mustContract } from "./contract-current.ts";
import { join } from "node:path";
import { loadVerdict } from "../contract/index.ts";
import type { Verdict, VerifyResult } from "../contract/index.ts";
import { runDirName } from "../dossier/index.ts";
import { buildPrFromDossier, ensureDraftPr } from "../pr/index.ts";
import type { PrBodyInput, PrClient, PullRequest } from "../pr/index.ts";
import { takenBatches } from "../pr/review-events.ts";
import { cleanPlain, say, word } from "./clean.ts";
import { diffClearance } from "./diff-facts.ts";
import type { CleanText } from "./clean.ts";
import { refTip, verifiedBySha } from "./facts.ts";
import { label } from "./perform.ts";
import { classifyFor, recordEnd, writeEvent } from "./state.ts";
import { noteBlocked } from "./steps.ts";
import { VERDICT_EVENT } from "./evaluate-step.ts";
import { FINDINGS_EVENT } from "./summary.ts";
import { move } from "./transition.ts";
import type { RunDeps, TaskDeps, TaskEnd } from "./types.ts";

export const PR_OPENED_EVENT = "pr.opened";
export const PR_LINKED_EVENT = "pr.linked";
export const NEEDS_PERSON_EVENT = "finalize.needs_person";
export const STUCK_EVENT = "finalize.stuck";
export const INFRA_EVENT = "run.infra";
export const FINALIZE_SCOPE = "finalize";

/**
 * What Finalize needs (spec 4.1). Absent: the loop ends at the accept, as it did before (`kiln run` without a GitHub repository).
 * - `client`: the PR client of the engine's own repository.
 * - `linkTracker`: tells the ticket about the PR. It MUST be idempotent per PR number (`TrackerAdapter.commentOnce` with a marker),
 *   because a crash between the comment and the `pr.linked` event runs it again.
 * - `knownSecrets`: values that must never reach the PR body.
 */
export type FinalizePort = {
  client: PrClient;
  linkTracker?: (pr: { number: number; url: string }) => Promise<void>;
  knownSecrets: readonly string[];
};

/** A payload read without a cast: the record, or an empty one. */
export const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : {});
export const str = (r: Record<string, unknown>, k: string): string | undefined => (typeof r[k] === "string" ? r[k] : undefined);

/** What Finalize reads: the task, its fenced store and its dossier, git for the branch tip, and the port. No slot, no agent, no workspace. */
export type FinalizeDeps = TaskDeps & Pick<RunDeps, "git" | "home" | "dossier" | "finalize">;

type Accepted = { head: string; verify: VerifyResult; grading: PrBodyInput["grading"]; diff: PrBodyInput["diff"]; verdict: Verdict };

/** The accepted head cannot be used: what a person must look at, in words that hold no path and no text of the file. */
type Unusable = { unusable: CleanText };

/**
 * The accepted head, from the store: the newest evaluator findings must be an `accept`; the `eval.verdict` event of the same run
 * must agree (decision, head); the head must have passed verify; and the verdict FILE in the dossier must say the same (task, head,
 * decision `accept`). `undefined`: nothing was accepted. `Unusable`: something was, but the record is missing, cut or disagrees: no
 * pull request, and a person is told once.
 */
function acceptedHead(d: FinalizeDeps): Accepted | Unusable | undefined {
  const id = d.cfg.task.task_id;
  const events = d.store.listEvents(id);
  const accepted = events.filter((e) => e.type === FINDINGS_EVENT).at(-1);
  if (accepted === undefined || str(rec(accepted.payload), "decision") !== "accept") return undefined;
  const head = str(rec(accepted.payload), "headSha");
  if (head === undefined) return undefined;
  const v = verifiedBySha(d.store, id, d.cfg.baseSha).get(head);
  if (v === undefined || !v.passed || v.result === null) return undefined;
  const clear = diffClearance(d.store, id, d.cfg.baseSha, head);
  if (!clear.ok) return { unusable: say`${word(head.slice(0, 8))} is not opened: ${cleanPlain(clear.why, 200)}` };
  const run = d.store.getRun(accepted.runId ?? -1);
  if (run === undefined) return { unusable: say`the run of the accepting findings is not in the store` };
  const ev = events.filter((e) => e.type === VERDICT_EVENT && e.runId === run.id).at(-1);
  if (str(rec(ev?.payload), "decision") !== "accept" || str(rec(ev?.payload), "headSha") !== head) return { unusable: say`the verdict event of run ${run.seq} does not say accept for ${word(head.slice(0, 8))}` };
  let verdict: Verdict;
  try {
    const text = readFileSync(join(d.dossier.root, "evidence", runDirName(label(run.seq)), "verdict.json"), "utf8");
    verdict = loadVerdict(text, { task: d.cfg.task, expectedHeadSha: head });
  } catch (e) {
    const code = rec(e).code;
    return { unusable: code === "ENOENT" ? say`the verdict file of run ${run.seq} is missing: no pull request is opened` : say`the verdict file of run ${run.seq} is unreadable or invalid: no pull request is opened` };
  }
  if (verdict.decision !== "accept") return { unusable: say`the verdict file of run ${run.seq} says ${word(String(verdict.decision))}, the events say accept: no pull request is opened` };
  return { head, verify: v.result, grading: v.grading, diff: clear.facts, verdict };
}

/**
 * Spec 4.2 has no row for a failed Finalize (PR_OPEN has none for infrastructure, a foreign PR or a settled one), and the table is not bent:
 * the task STAYS in PR_OPEN and nothing is marked `head-diverged` when the head did not diverge. A person sees the event
 * `finalize.needs_person` (written again only when the reason changes) and the run ends `paused`; the next pass tries again.
 */
function needsPerson(d: FinalizeDeps, reason: string, detail: CleanText): TaskEnd {
  const last = rec(d.store.listEvents(d.cfg.task.task_id).filter((e) => e.type === NEEDS_PERSON_EVENT).at(-1)?.payload);
  if (str(last, "reason") !== reason || str(last, "detail") !== detail) writeEvent(d, { type: NEEDS_PERSON_EVENT, payload: { reason, detail } });
  return { status: "paused", reason, detail };
}

/**
 * An infrastructure failure of Finalize (GitHub, the network): counted in a `run.infra` event of the scope `finalize`, and the pass ENDS
 * (`paused`); it does not sleep. The next pass tries again, after the backoff of spec 4.3 that `finalize-pass.ts` reads from the
 * events (so it survives a restart). Why not sleep here: a sleep inside the loop holds the slot and the lease without a beat, it could be
 * longer than the stall time, and a shutdown or a lost lease would have to cut it short. Ending the pass has none of those, and the
 * pass has to exist anyway for a task that no worker looks at. After `max_infra_retries` tries the marker `finalize.stuck` and the
 * event `finalize.needs_person` are written, and the count starts again.
 */
async function retryLater(d: FinalizeDeps, why: CleanText): Promise<TaskEnd> {
  const events = d.store.listEvents(d.cfg.task.task_id);
  const since = events.filter((e) => e.type === STUCK_EVENT).at(-1)?.seq ?? 0;
  const n = events.filter((e) => e.seq > since && e.type === INFRA_EVENT && str(rec(e.payload), "scope") === FINALIZE_SCOPE).length + 1;
  writeEvent(d, { type: INFRA_EVENT, payload: { scope: FINALIZE_SCOPE, why: why.slice(0, 500), infra: n } });
  if (n >= d.cfg.limits.max_infra_retries) {
    writeEvent(d, { type: STUCK_EVENT, payload: { retries: n } });
    return needsPerson(d, "finalize_infra", say`${n} tries to open the pull request did not work; the last: ${why}`);
  }
  return { status: "paused", reason: "finalize_infra", detail: say`the pull request could not be opened (try ${n}): ${why}` };
}

/** After a request for changes was taken in, the PR hears once per new accepted head that it is ready to be looked at again. The engine never dismisses a review. */
async function sayFixed(d: FinalizeDeps, port: FinalizePort, pr: PullRequest, head: string): Promise<void> {
  const taken = takenBatches(d.store.listEvents(d.cfg.task.task_id)).at(-1);
  if (taken === undefined || taken.batch.headSha === head) return;
  const marker = `<!-- kiln:fixed ${head.slice(0, 12)} -->`;
  const text = `${marker}\nFixed in \`${head.slice(0, 12)}\`, please look again. Kiln does not dismiss reviews: ${taken.batch.reviews.map((r) => `\`${r.login}\``).join(", ")} can approve again or dismiss the request.`;
  await port.client.commentOnce(port.client.own(pr, d.cfg.ref.replace(/^refs\/heads\//, "")), marker, text);
}

const has = (d: FinalizeDeps, type: string, n: number): boolean => d.store.listEvents(d.cfg.task.task_id).some((e) => e.type === type && rec(e.payload).number === n);

/**
 * The task is PR_OPEN and no `task.completed` is recorded: open the draft PR, record it once, tell the tracker once. Every step
 * reads what exists first, so a crash between any two of them is finished by the next run: the PR is found by its branch
 * (`ensureDraftPr`), `pr.opened` is written once per PR number, `pr.linked` once per number after the idempotent tracker call.
 * The pause, the budget and a cancel are checked by the loop before every step, so none of them gets a PR.
 */
export async function finalizeStep(d: FinalizeDeps): Promise<TaskEnd | undefined> {
  const port = d.finalize;
  if (port === undefined) return recordEnd(d, { status: "done", reason: "complete", detail: say`the evaluator accepted the head` });
  const found = acceptedHead(d);
  if (found !== undefined && "unusable" in found) return needsPerson(d, "verdict_unusable", found.unusable);
  const accepted = found;
  if (accepted === undefined) return needsPerson(d, "no_accepted_head", say`no verified head with an accepting verdict is recorded: no pull request is opened`);
  const tip = await refTip(d.git.engineGit, d.cfg.ref);
  if (tip !== accepted.head) return noteBlocked(d, move(d, "head-diverged", {}, say`the branch is at ${word(String(tip).slice(0, 8))}, the accepted head is ${word(accepted.head.slice(0, 8))}`));
  try {
    const built = buildPrFromDossier({ home: d.home, projectId: d.cfg.project.id, taskId: d.cfg.task.task_id }, { plan: mustContract(d.store, d.dossier, d.cfg.task.task_id).plan, verify: accepted.verify, grading: accepted.grading, diff: accepted.diff, verdict: accepted.verdict, knownSecrets: port.knownSecrets });
    const res = await ensureDraftPr({ client: port.client, branch: d.cfg.ref.replace(/^refs\/heads\//, ""), title: built.title, body: built.body, verifiedSha: accepted.head });
    switch (res.kind) {
      case "opened": {
        const n = res.pr.number;
        if (!has(d, PR_OPENED_EVENT, n)) writeEvent(d, { type: PR_OPENED_EVENT, payload: res.event.payload });
        // A cancel or a new version of the ticket can arrive while the PR is being made. The PR stays recorded (`pr.opened`), because the
        // reconciler closes the PR of a cancelled task from it (spec 4.2); but a task that is not PR_OPEN any more is not completed and the ticket is not told.
        const now = d.store.getTask(d.cfg.task.task_id)?.status;
        if (now !== "PR_OPEN") return { status: "paused", reason: "task_changed", detail: say`the task is ${word(String(now))} now; pull request #${n} is left to the reconciler` };
        await sayFixed(d, port, res.pr, accepted.head);
        if (port.linkTracker !== undefined && !has(d, PR_LINKED_EVENT, n)) {
          await port.linkTracker({ number: n, url: res.pr.url });
          writeEvent(d, { type: PR_LINKED_EVENT, payload: { number: n } });
        }
        return recordEnd(d, { status: "done", reason: "complete", detail: say`draft pull request #${n} is open for ${word(accepted.head.slice(0, 8))}` });
      }
      case "head-diverged":
        return noteBlocked(d, move(d, "head-diverged", {}, say`the pull request or the branch is at ${word(res.headSha.slice(0, 8))}, the accepted head is ${word(res.verifiedSha.slice(0, 8))}`));
      case "foreign-pr":
        return needsPerson(d, "foreign_pr", say`pull request #${res.pr.number} on the task branch is not the engine's: a person must look`);
      case "settled":
        return needsPerson(d, "pr_settled", say`pull request #${res.pr.number} on the task branch is ${word(res.pr.state)}: a person must decide`);
      case "head-not-pushed":
        return await retryLater(d, say`the accepted head ${word(accepted.head.slice(0, 8))} is not on GitHub yet`);
    }
  } catch (e) {
    const f = classifyFor(d, e);
    if (f.kind === "bug") throw e;
    // Policy and config end here with their reason, for a person: the table has no row from PR_OPEN to BLOCKED for them, and it is not bent.
    if (f.kind === "policy" || f.kind === "config") return needsPerson(d, f.kind, f.message);
    return await retryLater(d, f.message);
  }
}
