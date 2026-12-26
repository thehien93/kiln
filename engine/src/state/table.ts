import type { Action, EventName, FailureClass, ResumeStage, Stage, State } from "./types.ts";

// The transition table of spec 4.2 as frozen data. One entry per row of the spec table (a spec row with several
// outcomes is several entries). Names of events are the kebab-case ids of `EVENTS`.

type Prim = string | boolean | null;
/** `is`: the value equals it, or is one of the list. `not`: it equals none of them. */
export interface Cond {
  src: "task" | "ctx";
  key: string;
  is?: Prim | readonly Prim[];
  not?: Prim | readonly Prim[];
}

export type StageEffect = "clear" | "keep" | "from-resume" | Stage;
export type ResumeEffect = "clear" | "keep" | "on-block" | ResumeStage;
export type CounterEffect = "keep" | "inc" | "reset";

export interface Row {
  id: string;
  from: readonly State[];
  /** Only for rows from RUNNING: the stages the row applies to. Absent: any stage. */
  stage?: readonly Stage[];
  event: EventName;
  when: readonly Cond[];
  /** The highest priority wins when several rows match (spec: "Dòng này ưu tiên hơn"). */
  priority: number;
  /** `same` keeps the state (the row is a retry or a no-op that still writes its event). */
  to: State | "same";
  stageEffect: StageEffect;
  resumeEffect: ResumeEffect;
  attempts: CounterEffect;
  infra: CounterEffect;
  mergeLaps: CounterEffect;
  /** A resume adds 50% of max_runs (once per resume). */
  maxRunsBonus: boolean;
  /** The row ends in BLOCKED with this reason. */
  reason: string | null;
  /** Required when the row ends in BLOCKED (spec 4.4). */
  failureClass: FailureClass | null;
  /** The transition spawns an agent, so it reserves a run (ceiling `max-runs`). */
  spawns: boolean;
  /** Ceilings (attempts, runs, infra, merge laps, budget) are checked on this row. */
  ceilings: boolean;
  /** `limit-check`: the row exists only to turn a hit ceiling into BLOCKED. */
  ceilingOnly: boolean;
  actions: readonly Action[];
}

export const PRE_MERGE_RUNNING: readonly State[] = ["PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "MERGE_QUEUED"];
const WITH_PR: readonly State[] = ["QUEUED", "PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN", "AWAIT_HUMAN", "MERGE_QUEUED", "BLOCKED"];
const SETUP_FAIL_FROM: readonly State[] = ["PREPARING", "RUNNING", "EVALUATING"];
const POST_PR: readonly State[] = ["MERGE_QUEUED", "PR_OPEN", "AWAIT_HUMAN"];
const NOT_RUNNING_RESET = { attempts: "reset", infra: "reset", mergeLaps: "reset" } as const;

type Opts = Partial<Omit<Row, "id" | "from" | "event" | "to">>;

function row(id: string, from: readonly State[], event: EventName, to: State | "same", o: Opts = {}): Row {
  const base: Row = {
    id, from, event, to, when: [], priority: 0, stageEffect: "clear", resumeEffect: "clear", attempts: "keep", infra: "keep",
    mergeLaps: "keep", maxRunsBonus: false, reason: null, failureClass: null, spawns: false, ceilings: true, ceilingOnly: false, actions: [],
  };
  const keep = to === "same" ? { stageEffect: "keep", resumeEffect: "keep" } as const : {};
  const r = { ...base, ...keep, ...o };
  if (to === "BLOCKED") {
    if (!r.ceilingOnly && (!r.failureClass || !r.reason)) throw new TypeError(`row ${id} ends in BLOCKED without a reason and a failure class`);
    r.resumeEffect = o.resumeEffect ?? "on-block";
  }
  return Object.freeze({ ...r, from: Object.freeze([...r.from]), when: Object.freeze([...r.when]), actions: Object.freeze([...r.actions]) });
}

const ctx = (key: string, is: Cond["is"]): Cond => ({ src: "ctx", key, is });
const ctxNot = (key: string, not: Cond["not"]): Cond => ({ src: "ctx", key, not });
const task = (key: string, is: Cond["is"]): Cond => ({ src: "task", key, is });
const IMPL: readonly Stage[] = ["implement"];
const REBASE: readonly Stage[] = ["rebase"];

const RUN_IMPL = { stageEffect: "implement", spawns: true } as const;

export const TABLE: readonly Row[] = Object.freeze([
  row("intake-ready", ["INTAKE"], "readiness-ok", "QUEUED"),
  row("intake-fail", ["INTAKE"], "readiness-fail", "NEEDS_CLARIFICATION", { actions: ["comment-tracker"] }),
  row("ticket-edited-unclaimed", ["INTAKE", "NEEDS_CLARIFICATION", "QUEUED"], "ticket-edited", "INTAKE", { when: [ctx("everClaimed", false)] }),
  // The claim keeps `resume_stage`: spec 4.2 sends a resumed task QUEUED (resume_stage=...) -> claim -> PREPARING -> the stage, and PREPARING's `setup-ok` reads it.
  row("claim", ["QUEUED"], "claim", "PREPARING", { when: [ctx("depsSatisfied", true)], resumeEffect: "keep" }),
  row("setup-ok-verify", ["PREPARING"], "setup-ok", "VERIFYING", { when: [task("resumeStage", "verify")] }),
  row("setup-ok-resume", ["PREPARING"], "setup-ok", "RUNNING", { when: [task("resumeStage", ["plan", "implement", "rebase"])], stageEffect: "from-resume", spawns: true }),
  row("setup-ok-plan", ["PREPARING"], "setup-ok", "RUNNING", { when: [task("resumeStage", null), ctx("skipsPlan", false)], stageEffect: "plan", spawns: true }),
  row("setup-ok-implement", ["PREPARING"], "setup-ok", "RUNNING", { when: [task("resumeStage", null), ctx("skipsPlan", true)], ...RUN_IMPL }),
  // setup failures arrive after 4.4 classified them; the ceilings apply (spec exempts only the time of the classification)
  row("setup-fail-agent-preparing", ["PREPARING"], "setup-fail-agent", "RUNNING", { ...RUN_IMPL, attempts: "inc" }),
  row("setup-fail-agent-running", ["RUNNING"], "setup-fail-agent", "RUNNING", { stage: IMPL, ...RUN_IMPL, attempts: "inc" }),
  row("setup-fail-agent-evaluating", ["EVALUATING"], "setup-fail-agent", "RUNNING", { ...RUN_IMPL, attempts: "inc" }),
  row("setup-fail-infra-preparing", ["PREPARING"], "setup-fail-infra", "same", { infra: "inc", actions: ["backoff"] }),
  row("setup-fail-infra-running", ["RUNNING"], "setup-fail-infra", "same", { stage: IMPL, stageEffect: "keep", infra: "inc", actions: ["backoff"] }),
  row("setup-fail-infra-evaluating", ["EVALUATING"], "setup-fail-infra", "same", { infra: "inc", actions: ["backoff"] }),
  row("setup-fail-env-oops", SETUP_FAIL_FROM, "setup-fail-env", "same", { stage: IMPL, stageEffect: "keep", when: [ctx("oopsUsed", false)], spawns: true, actions: ["run-oops"] }),
  row("setup-fail-env-blocked", SETUP_FAIL_FROM, "setup-fail-env", "BLOCKED", { stage: IMPL, when: [ctx("oopsUsed", true)], reason: "setup-env", failureClass: "env" }),
  row("contract-agreed", ["RUNNING"], "contract-agreed", "RUNNING", { stage: ["plan"], ...RUN_IMPL }),
  row("contract-objected-once", ["RUNNING"], "contract-objected", "RUNNING", { stage: ["plan"], when: [ctx("contractObjectedBefore", false)], stageEffect: "plan", spawns: true }),
  row("contract-objected-twice", ["RUNNING"], "contract-objected", "BLOCKED", { stage: ["plan"], when: [ctx("contractObjectedBefore", true)], reason: "spec", failureClass: "spec" }),
  row("replan", ["RUNNING"], "replan", "RUNNING", { stage: IMPL, stageEffect: "plan", spawns: true, attempts: "inc" }),
  row("partial-progress", ["RUNNING"], "partial", "RUNNING", { stage: IMPL, when: [ctx("newStepsDone", true)], ...RUN_IMPL }),
  row("partial-no-progress", ["RUNNING"], "partial", "RUNNING", { stage: IMPL, when: [ctx("newStepsDone", false)], ...RUN_IMPL, attempts: "inc" }),
  row("implement-done", ["RUNNING"], "done", "VERIFYING", { stage: IMPL }),
  row("agent-blocked", ["RUNNING"], "blocked", "BLOCKED", { reason: "agent-blocked", failureClass: "spec" }),
  row("crash", ["RUNNING"], "crash", "RUNNING", { stageEffect: "keep", spawns: true, infra: "inc", actions: ["backoff"] }),
  row("rebase-done", ["RUNNING"], "rebase-done", "VERIFYING", { stage: REBASE }),
  row("rebase-next-conflict", ["RUNNING"], "rebase-next-conflict", "RUNNING", { stage: REBASE, stageEffect: "rebase", spawns: true }),
  row("rebase-redo", ["RUNNING"], "rebase-redo", "RUNNING", { stage: REBASE, stageEffect: "rebase", spawns: true, attempts: "inc" }),
  row("infra-error-prepare-verify", ["PREPARING", "VERIFYING"], "infra-error", "same", { infra: "inc", actions: ["backoff"] }),
  row("infra-error-evaluating", ["EVALUATING"], "infra-error", "same", { infra: "inc", spawns: true, actions: ["backoff"] }),
  row("infra-error-merge-queue", ["MERGE_QUEUED"], "infra-error", "same", { infra: "inc", actions: ["backoff"] }),
  row("verify-timeout", ["VERIFYING", "MERGE_QUEUED"], "verify-timeout", "RUNNING", { ...RUN_IMPL, attempts: "inc" }),
  row("verify-pass", ["VERIFYING"], "verify-pass", "EVALUATING", { spawns: true }),
  row("verify-fail", ["VERIFYING", "MERGE_QUEUED"], "verify-fail", "RUNNING", { ...RUN_IMPL, attempts: "inc" }),
  row("evaluator-accept", ["EVALUATING"], "accept", "PR_OPEN"),
  row("evaluator-reject", ["EVALUATING"], "reject", "RUNNING", { ...RUN_IMPL, attempts: "inc" }),
  row("evaluator-tampered", ["EVALUATING"], "evaluator-tampered", "BLOCKED", { reason: "policy", failureClass: "policy" }),
  row("ceiling-hit", PRE_MERGE_RUNNING, "limit-check", "BLOCKED", { ceilingOnly: true, ceilings: false }),
  row("policy-violation", PRE_MERGE_RUNNING, "policy-violation", "BLOCKED", { reason: "policy", failureClass: "policy" }),
  row("auto-merge", ["PR_OPEN"], "auto-merge-allowed", "MERGE_QUEUED"),
  row("needs-human", ["PR_OPEN"], "needs-human", "AWAIT_HUMAN", { actions: ["mark-pr-ready"] }),
  row("review-allows", ["AWAIT_HUMAN"], "review-allows", "MERGE_QUEUED"),
  row("merged-externally", WITH_PR, "merged-externally", "MERGED", { when: [ctx("hasOpenPr", true)], actions: ["stop-run", "release-slot", "record-merged-event"] }),
  row("changes-requested", ["AWAIT_HUMAN", "PR_OPEN"], "changes-requested", "QUEUED", { resumeEffect: "implement", attempts: "reset", ceilings: false, actions: ["ack-review-comments", "comment-pr"] }),
  row("changes-requested-merge-queue", ["MERGE_QUEUED"], "changes-requested", "QUEUED", { resumeEffect: "implement", attempts: "reset", ceilings: false, actions: ["ack-review-comments", "comment-pr", "set-merge-abort-flag"] }),
  row("pr-closed", WITH_PR, "pr-closed", "CANCELLED", { when: [ctx("hasOpenPr", true), ctx("closedByEngine", false)], actions: ["stop-run"] }),
  row("merge-done", ["MERGE_QUEUED"], "merge-done", "MERGED", { actions: ["record-merged-event"] }),
  row("merge-reevaluate", ["MERGE_QUEUED"], "merge-reevaluate", "EVALUATING", { mergeLaps: "inc", spawns: true, actions: ["update-pr-head"] }),
  row("review-not-allowed", ["MERGE_QUEUED"], "review-not-allowed", "AWAIT_HUMAN", { actions: ["comment-pr"] }),
  row("review-required", ["MERGE_QUEUED"], "review-required", "AWAIT_HUMAN", { actions: ["comment-pr"] }),
  row("merge-lap", ["MERGE_QUEUED"], "merge-lap", "same", { mergeLaps: "inc" }),
  row("head-diverged", WITH_PR, "head-diverged", "BLOCKED", { reason: "head-diverged", failureClass: "policy", actions: ["comment-pr"] }),
  row("rebase-conflict", ["MERGE_QUEUED"], "rebase-conflict", "RUNNING", { stageEffect: "rebase", spawns: true, attempts: "inc" }),
  row("learning-start", ["MERGED"], "learning-start", "LEARNING"),
  row("reflect-finished", ["LEARNING"], "reflect-finished", "DONE"),
  row("reverted", ["MERGED", "LEARNING", "DONE"], "revert-detected", "REVERTED", { actions: ["stop-run", "record-reverted-event", "signal", "downgrade-trust"] }),
  row("reverted-superseded", ["CANCELLED"], "revert-detected", "same", { when: [ctx("hasMergedEvent", true)], actions: ["record-reverted-event"] }),
  row("resume-adopt-head", ["BLOCKED"], "resume", "QUEUED", { priority: 10, when: [ctx("blockedReason", "head-diverged")], resumeEffect: "verify", actions: ["adopt-foreign-head", "invalidate-accepted-verdicts"] }),
  row("resume-post-pr", ["BLOCKED"], "resume", "PR_OPEN", { when: [ctx("blockedFrom", POST_PR)], ...NOT_RUNNING_RESET, maxRunsBonus: true, actions: ["refill-budget"] }),
  row("resume-stage", ["BLOCKED"], "resume", "QUEUED", { when: [ctxNot("blockedFrom", POST_PR)], resumeEffect: "keep", ...NOT_RUNNING_RESET, maxRunsBonus: true, actions: ["refill-budget"] }),
  row("blocked-ticket-edited", ["BLOCKED"], "ticket-edited", "CANCELLED", { actions: ["reintake-new-version"] }),
  row("ticket-edited-claimed", ["QUEUED", "PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN", "AWAIT_HUMAN", "MERGE_QUEUED"], "ticket-edited", "CANCELLED", { when: [ctx("everClaimed", true)], actions: ["reintake-new-version"] }),
  row("ticket-edited-merged", ["MERGED", "LEARNING"], "ticket-edited", "same", { actions: ["comment-tracker", "signal"] }),
  row("abandon", ["BLOCKED"], "abandon", "CANCELLED"),
  row("ticket-cancelled", ["INTAKE", "NEEDS_CLARIFICATION", ...WITH_PR], "ticket-cancelled", "CANCELLED", { actions: ["stop-run"] }),
  row("deps-unsatisfied-waiting", ["INTAKE", "NEEDS_CLARIFICATION", "QUEUED"], "deps-unsatisfied", "same", { actions: ["comment-tracker", "signal"] }),
  row("deps-unsatisfied-blocked", ["BLOCKED"], "deps-unsatisfied", "BLOCKED", { reason: "spec", failureClass: "spec", actions: ["comment-tracker", "signal"] }),
  row("deps-unsatisfied-blocks", ["PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN", "AWAIT_HUMAN", "MERGE_QUEUED"], "deps-unsatisfied", "BLOCKED", { reason: "spec", failureClass: "spec", actions: ["comment-tracker"] }),
]);
