import { taskBranch } from "../git/index.ts";
import { PrError } from "../pr/index.ts";
import type { PullRequest } from "../pr/index.ts";
import type { Task } from "../store/index.ts";
import { TRANSITION_EVENT } from "../state/index.ts";
import { T_COMPLETED, T_FINDINGS, T_PR_LINKED } from "./events.ts";
import { hasMarker } from "./facts.ts";
import type { TaskFacts } from "./facts.ts";
import type { PrPhase } from "./pr-duty.ts";
import { emit, step } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

/** At most this many writes to GitHub per tick: a long list of old tasks is walked in several ticks. A task that follows leaves the list. */
export const MAX_READY_PER_TICK = 25;
const MAX_WAIT = 64;
/** The answers that say GitHub itself does not work: the writes of the tick stop, one request is enough to know. */
const OUTAGE = new Set(["GITHUB_UNAVAILABLE", "OUTCOME_UNKNOWN"]);

interface Refused { n: number; until: number }
interface Health { tick: number; report: TickReport | undefined; attempts: number; ended: boolean; refused: Map<string, Refused> }
const all = new WeakMap<object, Health>();

function healthOf(d: ReconcilerDeps, report: TickReport): Health {
  let h = all.get(d);
  if (h === undefined) {
    h = { tick: 0, report: undefined, attempts: 0, ended: false, refused: new Map() };
    all.set(d, h);
  }
  if (h.report !== report) Object.assign(h, { report, tick: h.tick + 1, attempts: 0, ended: false });
  return h;
}

const last = (facts: TaskFacts, type: string) => facts.events.filter((e) => e.type === type).at(-1);
const field = (payload: unknown, key: string): unknown => (typeof payload === "object" && payload !== null ? Object.entries(payload).find(([k]) => k === key)?.[1] : undefined);

/**
 * Finalize is complete and the PR is at the accepted head (spec 4.2, issue #216). All of it comes from the store and the PR just read:
 * the PR is recorded (`pr.opened`) and linked to its ticket (`pr.linked`) under its number; a `task.completed` is newer than the last move into
 * PR_OPEN (the completion of an earlier cycle is not this one's); and the head of the PR is the head the engine pushed last and the head of the
 * newest accepting findings. GitHub's checks are not asked: the spec asks for them at the merge.
 */
function complete(d: ReconcilerDeps, task: Task, facts: TaskFacts, pr: PullRequest): boolean {
  if (!facts.prNumbers.includes(pr.number) || !hasMarker(facts.events, T_PR_LINKED, "number", pr.number)) return false;
  const entered = facts.events.filter((e) => e.type === TRANSITION_EVENT && field(e.payload, "to") === "PR_OPEN").at(-1)?.seq ?? 0;
  if ((last(facts, T_COMPLETED)?.seq ?? 0) <= entered) return false;
  const accepted = last(facts, T_FINDINGS)?.payload;
  if (field(accepted, "decision") !== "accept" || field(accepted, "headSha") !== pr.headSha) return false;
  return d.store.getPushState(d.project, `refs/heads/${taskBranch(task.id)}`).lastPushedSha === pr.headSha;
}

function failed(d: ReconcilerDeps, h: Health, report: TickReport, task: Task, e: unknown): void {
  const code = e instanceof PrError ? e.code : "error";
  const n = (h.refused.get(task.id)?.n ?? 0) + 1;
  const told = h.refused.has(task.id);
  h.refused.set(task.id, { n, until: h.tick + Math.min(2 ** n, MAX_WAIT) });
  if (e instanceof PrError && OUTAGE.has(e.code)) h.ended = true;
  if (!told) emit(d, report, { taskId: task.id, phase: "ready", code, detail: e instanceof Error ? e.name : "error" });
}

/**
 * PR_OPEN with a finished Finalize: the PR goes from draft to ready for review, then the task to AWAIT_HUMAN (the row `needs-human` of the table).
 * The order is the whole safety: the PR first (it sends nothing when it is not a draft, and is harmless twice), then the transition, under the lock the
 * tick holds. A kill between the two leaves a ready PR and a task in PR_OPEN, and the next tick makes the transition and writes nothing to GitHub.
 * It acts on PR_OPEN only, so a person who turns the PR back into a draft later starts nothing. Only `supervised` and `manual` exist this week: a person is
 * always needed (the merge queue of `auto` does not exist yet). Returns true when the task changed.
 */
export async function readyDuty(d: ReconcilerDeps, task: Task, facts: TaskFacts, pr: PrPhase, report: TickReport): Promise<boolean> {
  if (task.status !== "PR_OPEN" || pr.kind !== "ok" || pr.changed || pr.pr === undefined) return false;
  const found = pr.pr;
  if (found.state !== "open" || found.merged || !complete(d, task, facts, found)) return false;
  const h = healthOf(d, report);
  if (h.ended || (h.refused.get(task.id)?.until ?? 0) > h.tick) return false;
  if (found.draft) {
    if (h.attempts >= MAX_READY_PER_TICK) return false;
    h.attempts++;
    try {
      await d.prs.markReady(d.prs.own(found, taskBranch(task.id)));
    } catch (e) {
      failed(d, h, report, task, e);
      return false;
    }
  }
  h.refused.delete(task.id);
  const r = step(d.store, task, "needs-human", { limits: d.limits, redact: d.redact, facts, hasOpenPr: true });
  if (r.kind === "applied") report.applied.push({ taskId: task.id, event: "needs-human", to: r.task.status });
  else emit(d, report, { taskId: task.id, phase: "ready", code: r.kind === "stale" ? "stale" : r.code, detail: "needs-human" });
  return r.kind === "applied";
}
