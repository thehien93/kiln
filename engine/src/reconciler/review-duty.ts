import { REVIEW_DETAIL_PREFIX, REVIEW_SCAN_EVENT, REVIEW_TAKEN_EVENT, reviewKey } from "../pr/index.ts";
import type { GhReview, OwnedPr, TakenBatch, TakenReview } from "../pr/index.ts";
import { openBatch } from "../pr/review-events.ts";
import { taskBranch } from "../git/index.ts";
import { StoreError } from "../store/index.ts";
import type { Task, TaskLock } from "../store/index.ts";
import { cleanForPerson } from "./clean.ts";
import { gatherRequests, writersOf } from "./review-access.ts";
import type { AskBudget } from "./review-access.ts";
import type { TaskFacts } from "./facts.ts";
import { emit, step } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

const MAX_BODY = 4000;
const MAX_COMMENTS = 40;
const MAX_COMMENT = 1500;
const MAX_PATH = 300;

/** Spec 4.2: a person with write access or more asks for changes while the task waits for a person. MERGE_QUEUED is the merge stage's. */
const WAITING = ["PR_OPEN", "AWAIT_HUMAN"];

/** The one place a review becomes text for the agent: sanitized, redacted and cut, in that order, and only the reviewer's own line comments. */
async function takeIn(d: ReconcilerDeps, pr: OwnedPr, r: GhReview): Promise<TakenReview> {
  const login = r.login ?? "";
  const all = await d.prs.reviewComments(pr, r.id);
  // The endpoint lists the comments of this review only; a reply of somebody else sits in that person's own review. The author is checked again.
  const comments = all.filter((c) => c.login !== null && c.login === r.login).slice(0, MAX_COMMENTS)
    .map((c) => ({ path: cleanForPerson(c.path, d.redact, MAX_PATH), line: c.line, text: cleanForPerson(c.body, d.redact, MAX_COMMENT) }));
  return { id: r.id, login, submittedAt: r.submittedAt, body: cleanForPerson(r.body, d.redact, MAX_BODY), comments };
}

/** Who asked, for the intervention that the transition writes: the logins of the batch (they were checked as logins when the reviews were read). */
const actorOf = (batch: TakenBatch): string => batch.reviews.map((r) => r.login).join(",").slice(0, 200);

const reply = (key: string, logins: readonly string[]): { marker: string; text: string } => {
  const marker = `<!-- kiln:review ${key} -->`;
  return { marker, text: `${marker}\nKiln took in the request for changes from ${logins.map((l) => `\`${l}\``).join(", ")} and is working on it, on this branch and in this pull request. It will say here when a new head is ready. Kiln never dismisses a review: the reviewer does that, or approves again.` };
};

/**
 * Spec 4.2 and 4.6: the reviews of the PR over REST, only of people with write access or more. Each person's newest decisive review
 * decides. A CHANGES_REQUESTED that was not taken in leads to QUEUED with `resume_stage=implement` and attempts back to 0.
 *
 * The steps, each safe to repeat after a death between any two (the move is the last, and the only commit point):
 *  1. `review.taken` (the text, cleaned): written once per set of reviews. It counts as taken only after the move below;
 *  2. one reply on the PR (the marker makes it once, also after a crash between it and the move);
 *  3. the move `changes-requested`, whose detail names the batch.
 * Every write checks the task lock in its own transaction (a lost lock stops the work). A permission or a page that cannot be read is
 * "not known": nothing happens this tick and it is asked again.
 */
export async function reviewPhase(d: ReconcilerDeps, task: Task, facts: TaskFacts, lock: TaskLock, budget: AskBudget, report: TickReport): Promise<boolean> {
  const number = facts.prNumbers.at(-1);
  if (!WAITING.includes(task.status) || number === undefined) return false;
  const branch = taskBranch(task.id);
  const guarded = <T>(fn: () => T): T => d.store.transaction(() => { d.store.renewTaskLock(lock); return fn(); });
  const unknown = (detail: string): false => { emit(d, report, { taskId: task.id, phase: "review", code: "unknown-evidence", detail }); return false; };
  try {
    const pr = await d.prs.read(number);
    if (pr.state !== "open") return false;
    const owned = d.prs.own(pr, branch);
    const candidate = await gatherRequests(d, owned, task.id, facts, (state, pr) => guarded(() => d.store.appendEvent({ taskId: task.id, type: REVIEW_SCAN_EVENT, payload: { ...state, pr } })), report);
    const found = await writersOf(d, candidate, budget);
    const writers = found.writers;
    if (writers.length === 0) return found.failed ? unknown("a permission is not known yet") : false;
    const pushed = d.store.getPushState(d.project, `refs/heads/${branch}`).lastPushedSha;
    if (pushed === null || pushed !== owned.headSha) return unknown("the head of the PR is not the head the engine pushed");
    const key = reviewKey(writers.map((r) => r.id));
    let batch = openBatch(facts.events, key);
    if (batch === undefined) {
      const made: TakenBatch = { key, headSha: pushed, reviews: await Promise.all(writers.map((r) => takeIn(d, owned, r))) };
      guarded(() => d.store.appendEvent({ taskId: task.id, type: REVIEW_TAKEN_EVENT, payload: made }));
      batch = made;
    }
    const say = reply(key, batch.reviews.map((r) => r.login));
    // The lock is still ours and the task is still waiting for a person right before the reply: a cancelled task gets no "working on it".
    if (!guarded(() => WAITING.includes(d.store.getTask(task.id)?.status ?? ""))) return false;
    await d.prs.commentOnce(owned, say.marker, say.text);
    const r = guarded(() => step(d.store, task, "changes-requested", { limits: d.limits, redact: d.redact, facts, hasOpenPr: true, actor: actorOf(batch) }, `${REVIEW_DETAIL_PREFIX}${key}`));
    if (r.kind === "applied") report.applied.push({ taskId: task.id, event: "changes-requested", to: r.task.status });
    else emit(d, report, { taskId: task.id, phase: "review", code: r.kind === "stale" ? "stale" : r.code, detail: "changes-requested" });
    return r.kind === "applied";
  } catch (e) {
    if (e instanceof StoreError) throw e; // a lost lock or a store fault is not "unknown"
    return unknown(e instanceof Error ? e.name : "error");
  }
}
