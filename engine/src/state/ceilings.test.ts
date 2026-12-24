import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "./decide.ts";
import { ctxWith, task } from "./test-kit.ts";
import type { DecideContext, EngineEvent, TaskView } from "./types.ts";

// LIMITS in test-kit: maxAttempts 9, maxInfra 9, maxMergeLaps 9. Task defaults: attempts 2, infra 3, laps 4, runs 1 of 10.
function run(t: TaskView, ev: string, c: Partial<DecideContext> = {}) {
  const e: EngineEvent = { name: ev };
  return decide(t, e, ctxWith(c));
}
const implementing = (o: Partial<TaskView> = {}) => task("RUNNING", { stage: "implement", ...o });

test("attempts: the counter reaching max_attempts blocks, one below does not", () => {
  const hit = run(task("VERIFYING", { attempts: 8 }), "verify-fail");
  assert.ok(hit.kind === "transition");
  assert.deepEqual([hit.to, hit.reason, hit.attempts, hit.rowId, hit.stage, hit.resumeStage, hit.failureClass], ["BLOCKED", "max-attempts", 9, "ceiling:verify-fail", null, "verify", "verify"]);
  assert.deepEqual(hit.actions, []);
  const below = run(task("VERIFYING", { attempts: 7 }), "verify-fail");
  assert.ok(below.kind === "transition" && below.to === "RUNNING" && below.attempts === 8);
});

test("attempts: a row that does not count an attempt is blocked too when the counter is already at the maximum", () => {
  const out = run(task("VERIFYING", { attempts: 9 }), "verify-pass");
  assert.ok(out.kind === "transition" && out.to === "BLOCKED" && out.reason === "max-attempts");
});

test("runs: a transition that spawns needs runs + 1 <= max_runs; one that does not spawn is not stopped", () => {
  const full = run(task("VERIFYING", { runs: 10, maxRuns: 10 }), "verify-pass");
  assert.ok(full.kind === "transition" && full.to === "BLOCKED" && full.reason === "max-runs");
  const last = run(task("VERIFYING", { runs: 9, maxRuns: 10 }), "verify-pass");
  assert.ok(last.kind === "transition" && last.to === "EVALUATING");
  const noSpawn = run(implementing({ runs: 10, maxRuns: 10 }), "done");
  assert.ok(noSpawn.kind === "transition" && noSpawn.to === "VERIFYING");
});

test("infra: reaching max_infra_retries blocks, one below does not", () => {
  const hit = run(implementing({ infra: 8 }), "crash");
  assert.ok(hit.kind === "transition");
  assert.deepEqual([hit.to, hit.reason, hit.infra, hit.resumeStage], ["BLOCKED", "max-infra", 9, "implement"]);
  const below = run(implementing({ infra: 7 }), "crash");
  assert.ok(below.kind === "transition" && below.to === "RUNNING" && below.infra === 8);
});

test("merge laps: more laps than max_merge_laps blocks; exactly the maximum does not", () => {
  const hit = run(task("MERGE_QUEUED", { mergeLaps: 9 }), "merge-lap");
  assert.ok(hit.kind === "transition");
  assert.deepEqual([hit.to, hit.reason, hit.mergeLaps], ["BLOCKED", "max-merge-laps", 10]);
  const edge = run(task("MERGE_QUEUED", { mergeLaps: 8 }), "merge-lap");
  assert.ok(edge.kind === "transition" && edge.to === "MERGE_QUEUED" && edge.mergeLaps === 9);
  const reeval = run(task("MERGE_QUEUED", { mergeLaps: 9 }), "merge-reevaluate");
  assert.ok(reeval.kind === "transition" && reeval.reason === "max-merge-laps");
});

test("budget: an exhausted budget blocks every running transition", () => {
  for (const [t, ev] of [[task("VERIFYING"), "verify-pass"], [implementing(), "done"], [task("MERGE_QUEUED"), "merge-lap"], [task("EVALUATING"), "accept"]] as const) {
    const out = run(t, ev, { budgetExhausted: true });
    assert.ok(out.kind === "transition" && out.to === "BLOCKED" && out.reason === "budget", ev);
  }
});

test("when several ceilings are hit the reason is the first of attempts, runs, infra, merge laps, budget", () => {
  const t = task("MERGE_QUEUED", { attempts: 9, runs: 10, maxRuns: 10, infra: 9, mergeLaps: 9 });
  const reason = (tt: TaskView, c: Partial<DecideContext>) => { const o = run(tt, "merge-reevaluate", c); return o.kind === "transition" ? o.reason : o.code; };
  assert.equal(reason(t, { budgetExhausted: true }), "max-attempts");
  assert.equal(reason({ ...t, attempts: 2 }, { budgetExhausted: true }), "max-runs");
  assert.equal(reason({ ...t, attempts: 2, runs: 1 }, { budgetExhausted: true }), "max-infra");
  assert.equal(reason({ ...t, attempts: 2, runs: 1, infra: 3 }, { budgetExhausted: true }), "max-merge-laps");
  assert.equal(reason({ ...t, attempts: 2, runs: 1, infra: 3, mergeLaps: 4 }, { budgetExhausted: true }), "budget");
});

test("setup failures arrive after the classification, so every ceiling applies to them, each at its limit", () => {
  const blockedBy = (t: TaskView, ev: string, c: Partial<DecideContext> = {}) => {
    const o = run(t, ev, c);
    return o.kind === "transition" ? [o.to, o.reason, o.failureClass] : [o.code];
  };
  // setup-fail-agent: attempts + 1, spawns a run
  assert.deepEqual(blockedBy(task("PREPARING", { attempts: 8 }), "setup-fail-agent"), ["BLOCKED", "max-attempts", "verify"]);
  assert.deepEqual(blockedBy(task("PREPARING", { attempts: 7 }), "setup-fail-agent"), ["RUNNING", undefined, undefined]);
  assert.deepEqual(blockedBy(task("EVALUATING", { runs: 10, maxRuns: 10 }), "setup-fail-agent"), ["BLOCKED", "max-runs", "policy"]);
  assert.deepEqual(blockedBy(task("EVALUATING", { runs: 9, maxRuns: 10 }), "setup-fail-agent"), ["RUNNING", undefined, undefined]);
  assert.deepEqual(blockedBy(implementing(), "setup-fail-agent", { budgetExhausted: true }), ["BLOCKED", "budget", "policy"]);
  // setup-fail-infra: infra + 1, no spawn
  assert.deepEqual(blockedBy(task("PREPARING", { infra: 8 }), "setup-fail-infra"), ["BLOCKED", "max-infra", "infra"]);
  assert.deepEqual(blockedBy(task("PREPARING", { infra: 7 }), "setup-fail-infra"), ["PREPARING", undefined, undefined]);
  assert.deepEqual(blockedBy(task("EVALUATING", { runs: 10, maxRuns: 10 }), "setup-fail-infra"), ["EVALUATING", undefined, undefined]);
  assert.deepEqual(blockedBy(implementing(), "setup-fail-infra", { budgetExhausted: true }), ["BLOCKED", "budget", "policy"]);
  // setup-fail-env: the oops run is a spawn, so max_runs applies to it
  assert.deepEqual(blockedBy(task("PREPARING", { runs: 10, maxRuns: 10 }), "setup-fail-env"), ["BLOCKED", "max-runs", "policy"]);
  assert.deepEqual(blockedBy(task("PREPARING", { runs: 9, maxRuns: 10 }), "setup-fail-env"), ["PREPARING", undefined, undefined]);
  assert.deepEqual(blockedBy(task("EVALUATING", { attempts: 9 }), "setup-fail-env"), ["BLOCKED", "max-attempts", "verify"]);
  assert.deepEqual(blockedBy(task("PREPARING"), "setup-fail-env", { budgetExhausted: true }), ["BLOCKED", "budget", "policy"]);
  // the second env failure keeps its own reason, also under a ceiling
  assert.deepEqual(blockedBy(task("PREPARING", { runs: 10, maxRuns: 10 }), "setup-fail-env", { oopsUsed: true, budgetExhausted: true }), ["BLOCKED", "setup-env", "env"]);
});

test("precedence: a row that already ends in BLOCKED, CANCELLED or MERGED keeps its own result under any ceiling", () => {
  const all: Partial<DecideContext> = { budgetExhausted: true };
  const t = task("MERGE_QUEUED", { attempts: 9, infra: 9, mergeLaps: 9, runs: 10, maxRuns: 10 });
  const blocked = run(t, "policy-violation", all);
  assert.ok(blocked.kind === "transition" && blocked.reason === "policy" && blocked.rowId === "policy-violation");
  const merged = run(t, "merge-done", all);
  assert.ok(merged.kind === "transition" && merged.to === "MERGED");
  const cancelled = run(t, "ticket-cancelled", all);
  assert.ok(cancelled.kind === "transition" && cancelled.to === "CANCELLED");
});

test("ceilings apply only to a task that is running before MERGED", () => {
  const all: Partial<DecideContext> = { budgetExhausted: true };
  for (const [t, ev, to] of [[task("PR_OPEN", { attempts: 9 }), "needs-human", "AWAIT_HUMAN"], [task("QUEUED", { attempts: 9 }), "claim", "PREPARING"], [task("MERGED", { attempts: 9 }), "learning-start", "LEARNING"], [task("LEARNING", { attempts: 9 }), "reflect-finished", "DONE"]] as const) {
    const out = run(t, ev, { ...all, depsSatisfied: true });
    assert.ok(out.kind === "transition" && out.to === to, ev);
  }
});

test("a request for changes resets the cycle, so a spent budget does not block it", () => {
  const out = run(task("MERGE_QUEUED", { attempts: 9 }), "changes-requested", { budgetExhausted: true });
  assert.ok(out.kind === "transition" && out.to === "QUEUED" && out.attempts === 0);
});

test("limit-check: blocks with the ceiling that is reached, is refused when none is", () => {
  assert.deepEqual(pick(run(task("EVALUATING", { runs: 10, maxRuns: 10 }), "limit-check")), ["BLOCKED", "max-runs", "verify"]);
  assert.deepEqual(pick(run(task("PREPARING", { infra: 9 }), "limit-check")), ["BLOCKED", "max-infra", null]);
  const none = run(task("EVALUATING"), "limit-check");
  assert.ok(none.kind === "refused" && none.code === "no-ceiling-hit");
  function pick(o: ReturnType<typeof run>) { assert.ok(o.kind === "transition"); return [o.to, o.reason, o.resumeStage]; }
});

test("a block remembers where to resume: the stage it was in, or verify", () => {
  const stage = run(task("RUNNING", { stage: "rebase", attempts: 8 }), "rebase-redo");
  assert.ok(stage.kind === "transition" && stage.to === "BLOCKED" && stage.resumeStage === "rebase" && stage.stage === null);
  const prep = run(task("PREPARING", { resumeStage: "plan" }), "policy-violation");
  assert.ok(prep.kind === "transition" && prep.resumeStage === "plan");
});

test("resume: max_runs grows by half of itself (rounded up) and the counters restart", () => {
  const out = run(task("BLOCKED", { maxRuns: 7, attempts: 5, infra: 6, mergeLaps: 7 }), "resume", { blockedFrom: "RUNNING" });
  assert.ok(out.kind === "transition");
  assert.deepEqual([out.maxRuns, out.attempts, out.infra, out.mergeLaps], [11, 0, 0, 0]);
});

test("a ceiling carries the failure class of its cause: reject -> evaluate, rebase and merge laps -> conflict, infra -> infra, budget and runs -> policy", () => {
  const cls = (t: TaskView, ev: string, c: Partial<DecideContext> = {}) => { const o = run(t, ev, c); return o.kind === "transition" ? o.failureClass : o.code; };
  assert.equal(cls(task("EVALUATING", { attempts: 8 }), "reject"), "evaluate");
  assert.equal(cls(task("VERIFYING", { attempts: 8 }), "verify-fail"), "verify");
  assert.equal(cls(task("RUNNING", { stage: "rebase", attempts: 8 }), "rebase-redo"), "conflict");
  assert.equal(cls(task("MERGE_QUEUED", { attempts: 8 }), "rebase-conflict"), "conflict");
  assert.equal(cls(task("VERIFYING", { attempts: 8 }), "verify-timeout"), "verify");
  assert.equal(cls(implementing({ attempts: 8 }), "replan"), "spec");
  assert.equal(cls(implementing({ attempts: 8 }), "partial"), "spec");
  assert.equal(cls(task("PREPARING", { attempts: 8 }), "setup-fail-agent"), "verify");
  assert.equal(cls(task("MERGE_QUEUED", { mergeLaps: 9 }), "merge-lap"), "conflict");
  assert.equal(cls(implementing({ infra: 8 }), "crash"), "infra");
  assert.equal(cls(task("VERIFYING"), "verify-pass", { budgetExhausted: true }), "policy");
  assert.equal(cls(task("VERIFYING", { runs: 10, maxRuns: 10 }), "verify-pass"), "policy");
  assert.equal(cls(task("EVALUATING", { runs: 10, maxRuns: 10 }), "limit-check"), "policy");
});
