import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { RunInput } from "../adapters/agent/index.ts";
import { runDirName } from "../dossier/index.ts";
import { EvaluateFailure } from "../evaluate/index.ts";
import type { EvaluateCode } from "../evaluate/index.ts";
import { spentUsd } from "./limits.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { BLOCK_REASONS, assertKnownReason } from "./failure-class.ts";
import { move } from "./transition.ts";
import { FAIL, PASS, REF, TASK_ID, seedRunning, handoffOf, makeEnv, planWith, resultOf, verdictOf } from "./test-kit.ts";
import type { Env, Options, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(o: Options = {}): Promise<Env> {
  const e = await makeEnv(o);
  open.push(e);
  return e;
}
const task = (e: Env) => e.store.getTask(TASK_ID)!;
const events = (e: Env, type: string) => e.store.listEvents(TASK_ID).filter((x) => x.type === type);
const finishAll = (i: RunInput) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
const reject = (sha: string, description = "the button does nothing") =>
  ({ kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "reject", [{ criterion: "functional", severity: "critical", file: "src/a.ts", line: 3, description, repro: "click it" }]) }) as const;
const blockedEvent = (e: Env) => events(e, "task.blocked").at(-1)!.payload as { reason: string; failure_class: string; detail: string };

describe("reject and verify fail go back to implement (spec 6.2)", () => {
  test("a reject sends the findings to the next implement run, fenced and redacted, costs one attempt, and the next head is accepted", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.evalScript = (sha, n) => (n === 1 ? reject(sha, "wrong value, key k-0123456789 leaked") : { kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    assert.equal(task(e).status, "PR_OPEN");
    assert.equal(task(e).attempts, 1);
    assert.equal(e.calls.agent.length, 2, "a fix run is spawned although the rejected head was complete");
    const brief = e.calls.agent[1]!.brief;
    assert.match(brief, /wrong value/);
    assert.match(brief, /KILN-UNTRUSTED/);
    assert.doesNotMatch(brief, /k-0123456789/);
    assert.notEqual(e.evalCalls[0]!.headSha, e.evalCalls[1]!.headSha);
    assert.deepEqual(e.evalCalls[0]!.implementers, [{ runtime: "claude", model: "model-x" }], "implementers come from the engine's own assignment records");
  });

  test("the verdict of every evaluator run is stored in the dossier as evidence of that run", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.evalScript = (sha, n) => (n === 1 ? reject(sha) : { kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") });
    await runTask(e.deps);
    const read = (label: string) => JSON.parse(readFileSync(join(e.deps.dossier.root, "evidence", runDirName(label), "verdict.json"), "utf8")) as { decision: string };
    assert.equal(read("r-0002").decision, "reject");
    assert.equal(read("r-0004").decision, "accept");
  });

  test("a run and an evaluation that end without a cost count at what was reserved for them, so the next spawn of the task is out of budget", async () => {
    const e = await env({ steps: 3, limits: { run_budget_usd: 3, task_budget_usd: 4 } });
    e.script = finishAll as Script; // finishAll reports no cost
    e.evalScript = (sha) => reject(sha); // no cost either
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "budget"], end.detail);
    assert.equal(e.calls.agent.length, 1, "the fix run was never spawned");
    assert.equal(events(e, "run.cost").length, 0, "no cost event: the cost is unknown, not 0");
    assert.equal(spentUsd(e.store, e.deps.cfg, TASK_ID), 4, "3 reserved for the implement run and the 1 left for the evaluation");
  });

  test("a failed verify goes back to implement with its findings and costs one attempt, never infra", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.verifyScript = (_s, n) => (n === 1 ? FAIL : PASS);
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.deepEqual([task(e).attempts, task(e).infra], [1, 0]);
    assert.match(e.calls.agent[1]!.brief, /boom/, "the verify summary reaches the next brief");
  });

  test("an infrastructure failure of verify is infra-error: same state, no attempt, bounded by max_infra_retries even when the head causes it every time", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.verifyScript = () => { throw new Error("docker daemon went away"); };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason, task(e).attempts], ["blocked", "max_infra_retries", 0]);
    assert.equal(e.calls.verify.length, e.deps.cfg.limits.max_infra_retries);
    assert.equal(e.evalCalls.length, 0, "an evaluator is never paid for a head that was not verified");
  });
});

describe("a verify that timed out", () => {
  test("is the row verify-timeout (one attempt, finding timeout), told apart from a fail", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    seedRunning(e, 20);
    move(e.deps, "done"); // RUNNING[implement] -> VERIFYING at the base head
    e.store.beginPush("proj", REF, e.base);
    e.store.promotePush("proj", REF);
    e.store.appendEvent({ taskId: TASK_ID, type: "run.verified", payload: { sha: e.base, passed: false, stage: "verify", reason: "verify timed out and was killed", result: null, timedOut: true, grading: { base: e.base, grader: "0".repeat(40), touched: false, failed: "base", changed: [], changedTotal: 0, baseRun: { verifyId: "v-b", passed: false, stage: "verify", outcome: "timed_out", reason: "t" }, graderRefLeft: false } } });
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    const t = events(e, "task.transition").map((x) => x.payload as { event: string; detail?: string });
    const row = t.find((x) => x.event === "verify-timeout");
    assert.match(row?.detail ?? "", /timeout/);
    assert.equal(t.some((x) => x.event === "verify-fail"), false);
    assert.equal(task(e).attempts, 1);
  });
});

describe("out of attempts is BLOCKED with a summary for a person", () => {
  test("an evaluator that always rejects ends BLOCKED max_attempts, with the causes, a failure_class and the transition event", async () => {
    const e = await env({ steps: 3, limits: { max_attempts: 2 } });
    e.script = finishAll as Script;
    e.evalScript = (sha) => reject(sha, "still wrong");
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "max_attempts"]);
    assert.match(end.detail, /Blocked \(max_attempts\) after 2 attempts/);
    assert.match(end.detail, /evaluator rejected .*still wrong/);
    assert.equal(task(e).status, "BLOCKED");
    assert.equal(blockedEvent(e).failure_class, "evaluate", "the table row decides the class: an evaluator reject is `evaluate` (spec 4.4)");
    const t = events(e, "task.transition").at(-1)!.payload as { from: string; to: string; event: string; reason: string };
    assert.deepEqual([t.from, t.to, t.event, t.reason], ["EVALUATING", "BLOCKED", "reject", "max-attempts"]);
    // running again spawns nothing
    const runs = task(e).runs;
    assert.equal((await runTask(e.deps)).reason, "max_attempts");
    assert.equal(task(e).runs, runs);
  });
});

describe("an infrastructure failure of the evaluator is never a reject (spec 4.2)", () => {
  const fail = (code: EvaluateCode): never => { throw new EvaluateFailure(code, `${code} happened`); };

  test("a stalled evaluator is infra+1 in the same state: no attempt, no reject, then the verdict counts", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.evalScript = (sha, n) => (n === 1 ? fail("stalled") : { kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") });
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.deepEqual([task(e).attempts, task(e).infra], [0, 1]);
    assert.equal(e.calls.agent.length, 1, "no implement run was spawned for it");
    assert.equal(e.calls.sleeps.includes(10_000), true);
  });

  for (const code of ["context_exceeded", "stalled", "output_too_large", "checkout_failed", "file_list_refused"] as const) {
    test(`${code} can be caused by the head: a head that always causes it ends BLOCKED at max_infra_retries, with no attempt`, async () => {
      const e = await env({ steps: 3 });
      e.script = finishAll as Script;
      e.evalScript = () => fail(code);
      const end = await runTask(e.deps);
      assert.deepEqual([end.status, end.reason], ["blocked", "max_infra_retries"]);
      assert.equal(task(e).attempts, 0);
      assert.equal(e.evalCalls.length, e.deps.cfg.limits.max_infra_retries, "bounded: exactly the ceiling");
      assert.equal(blockedEvent(e).failure_class, "infra");
    });
  }

  for (const code of ["brief_over_budget", "diff_refused", "evaluator_same_as_implementer", "budget_exceeded"] as const) {
    test(`${code} is policy: BLOCKED at once, never an infra retry`, async () => {
      const e = await env({ steps: 3 });
      e.script = finishAll as Script;
      e.evalScript = () => fail(code);
      const end = await runTask(e.deps);
      assert.equal(end.status, "blocked");
      assert.equal(end.reason, "evaluator_policy");
      assert.deepEqual([task(e).infra, task(e).attempts, e.evalCalls.length], [0, 0, 1]);
    });
  }

  test("checkout_changed is evaluator-tampered (policy), and app_failed is never a reject", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.evalScript = () => fail("checkout_changed");
    assert.equal((await runTask(e.deps)).reason, "evaluator_tampered");
    const f = await env({ steps: 3 });
    f.script = finishAll as Script;
    f.evalScript = () => ({ kind: "app_failed", failure: { stage: "start", outcome: "failed", reason: "exit 1", logTail: "boom", verifyId: "v", cleanupFailed: false } });
    const end = await runTask(f.deps);
    assert.deepEqual([end.status, end.reason, task(f).attempts], ["blocked", "app_failed", 0]);
  });

  test("a task without an evaluator cannot pass EVALUATING: BLOCKED config, never PR_OPEN", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    delete e.deps.evaluator;
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "evaluator_unavailable"]);
  });
});

describe("the evaluator reviews the contract once at Plan (spec 6.1)", () => {
  const planning = (): Script => (i) => (i.stage === "plan" ? resultOf({ plan: planWith(3) }) : finishAll(i));

  test("an agreement freezes the contract and goes on to implement", async () => {
    const e = await env({ frozen: false });
    e.script = planning();
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.equal(e.reviewCalls, 1);
    assert.equal(readdirSync(e.deps.dossier.root).includes("contract.md"), true);
  });

  test("one objection sends the planner back once with the objections in its brief; the second objection is BLOCKED", async () => {
    const e = await env({ frozen: false });
    e.script = planning();
    e.reviewScript = () => ({ decision: "object", objections: ["AC 2 has no way to be checked"], cleanupFailed: false });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "contract_objected"]);
    assert.equal(e.reviewCalls, 2);
    assert.equal(e.calls.agent.filter((i) => i.stage === "plan").length, 2);
    assert.match(e.calls.agent[1]!.brief, /AC 2 has no way to be checked/);
    assert.equal(readdirSync(e.deps.dossier.root).includes("contract.md"), false, "no contract was frozen");
    assert.equal(blockedEvent(e).failure_class, "spec");
  });

  test("an objection then an agreement goes on to implement", async () => {
    const e = await env({ frozen: false });
    e.script = planning();
    e.reviewScript = (n) => (n === 1 ? { decision: "object", objections: ["too coarse"], cleanupFailed: false } : { decision: "agree", objections: [], cleanupFailed: false });
    assert.equal((await runTask(e.deps)).status, "done");
  });

  test("a reviewer that equals the planner in (runtime, model) is refused before it is paid", async () => {
    const e = await env({ frozen: false });
    e.script = planning();
    e.deps.cfg.project.agents.plan = { runtime: "codex", model: "gpt-5" };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason, e.reviewCalls], ["blocked", "evaluator_policy", 0]);
  });

  test("an answer that is neither agree nor object is an infra failure, not an agreement", async () => {
    const e = await env({ frozen: false });
    e.script = planning();
    e.reviewScript = () => ({ decision: "agree-ish" } as never);
    const end = await runTask(e.deps);
    assert.deepEqual([end.reason, task(e).attempts], ["max_infra_retries", 0]);
  });
});

describe("every way to BLOCKED has a failure_class", () => {
  test("each reason written by run/ is in the table, and a reason outside it throws", () => {
    const dir = new URL(".", import.meta.url).pathname;
    const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.includes(".test.") && f !== "failure-class.ts");
    const used = new Set<string>();
    for (const f of sources) {
      const text = readFileSync(join(dir, f), "utf8");
      for (const m of text.matchAll(/(?:block\(d, |status: "blocked", reason: )"([a-z_]+)"/g)) used.add(m[1]!);
    }
    assert.ok(used.size >= 8, "the scan found the reasons");
    for (const r of used) assert.ok((BLOCK_REASONS as readonly string[]).includes(r), `${r} is not a listed block reason`);
    assert.throws(() => assertKnownReason("made_up_reason"), /not listed/);
  });
});

/** The process dies after the verdict is recorded and before its transition: the first read of the task after the evaluator answered throws, once. */
function crashAfterVerdict(e: Env): void {
  const inner = e.evalScript;
  let armed = false;
  let fired = false;
  e.evalScript = async (sha, n) => { const r = await inner(sha, n); armed = !fired; return r; };
  const get = e.store.getTask.bind(e.store);
  e.store.getTask = (id) => {
    if (armed) { armed = false; fired = true; throw new Error("power cut"); }
    return get(id);
  };
}

describe("restart and crash (L1)", () => {
  test("a crash between the verdict and its transition replays the transition: no second evaluator run, same end", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    crashAfterVerdict(e);
    await assert.rejects(runTask(e.deps), /power cut/);
    assert.equal(task(e).status, "EVALUATING");
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.equal(e.evalCalls.length, 1, "the recorded verdict was applied, not paid for again");
    assert.equal(task(e).status, "PR_OPEN");
  });

  test("a crash between the reject verdict and its transition does not lose the reject or count it twice", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.evalScript = (sha, n) => (n === 1 ? reject(sha) : { kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") });
    crashAfterVerdict(e);
    await assert.rejects(runTask(e.deps), /power cut/);
    assert.equal(task(e).attempts, 0);
    assert.equal((await runTask(e.deps)).status, "done");
    assert.deepEqual([task(e).attempts, e.evalCalls.length], [1, 2]);
  });
});

describe("two tasks in one process (a scheduler calls recoverEngine once, then runTask per task)", () => {
  test("a task that starts late does not disturb the one that runs: runTask never runs engine-wide recovery", async () => {
    const a = await env({ steps: 3 });
    const b = await env({ steps: 3 });
    let releaseA!: () => void;
    const holdA = new Promise<void>((r) => { releaseA = r; });
    let aInRun!: () => void;
    const aStarted = new Promise<void>((r) => { aInRun = r; });
    a.script = async (i) => { aInRun(); await holdA; return finishAll(i); };
    b.script = finishAll as Script;
    await recoverEngine(a.deps);
    const runA = runTask(a.deps);
    await aStarted;
    const endB = await runTask(b.deps); // starts while A's agent is running
    releaseA();
    const endA = await runA;
    assert.deepEqual([endA.status, endB.status], ["done", "done"]);
    assert.deepEqual([a.calls.startup, b.calls.startup], [1, 0], "recovery ran once, for the engine, and not for the late task");
    assert.equal(a.calls.agent.length, 1, "A's run was not treated as crashed");
  });
});

describe("a failing `setup` before a spawn is classified by re-running it on base (spec 4.4)", () => {
  const partialThenDone: Script = (i, n) => resultOf({ handoff: handoffOf(i, { completed_steps: n === 1 ? ["plan#1"] : ["plan#2", "plan#3"], status: n === 1 ? "partial" : "done" }) });

  test("it passes on base and fails on the head: the agent's fault, attempts+1, and the run starts with the log and without setup", async () => {
    const e = await env({ steps: 3, setup: "make setup" });
    e.script = partialThenDone;
    e.setupFails = (sha) => sha !== e.base;
    e.deps.setupRunner = async (req) => ({ passed: req.sha === e.base, logTail: "TypeError: the head broke the build" });
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.deepEqual([task(e).attempts, task(e).infra], [1, 0]);
    assert.deepEqual(e.calls.prepareSetups, ["make setup", "make setup", undefined], "base run, failed prepare of the head, then the retried prepare asks for no setup");
    assert.match(e.calls.agent[1]!.brief, /the head broke the build/);
    assert.match(e.calls.agent[1]!.brief, /KILN-UNTRUSTED/);
  });

  test("it fails on base too, for ever: BLOCKED setup_failed (class env), never an attempt", async () => {
    const e = await env({ steps: 3, setup: "make setup" });
    e.script = finishAll as Script;
    e.setupFails = () => true;
    e.deps.setupRunner = async () => ({ passed: false, logTail: "registry down" });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason, task(e).attempts], ["blocked", "setup_failed", 0]);
    assert.equal(blockedEvent(e).failure_class, "env");
  });

  test("it passes again at once on base and on the head: transient infra, infra+1, then the run goes on", async () => {
    const e = await env({ steps: 3, setup: "make setup" });
    e.script = finishAll as Script;
    let fails = 1;
    e.setupFails = () => fails-- > 0;
    e.deps.setupRunner = async () => ({ passed: true, logTail: "" });
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.deepEqual([task(e).attempts, task(e).infra], [0, 1]);
  });
});

describe("app_failed is classified by re-running the app sequence on base before anything blocks (spec 4.4)", () => {
  const appFailed = { kind: "app_failed", failure: { stage: "start", outcome: "failed", reason: "exit 1", logTail: "boom", verifyId: "v", cleanupFailed: false } } as const;

  test("it starts on base and not on the head: the agent's fault, back to implement with the log, attempts+1, never a reject verdict", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.evalScript = (sha, n) => (n === 1 ? appFailed : { kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") });
    e.deps.appSetupRunner = async (req) => ({ passed: req.sha === e.base, logTail: "Error: port 3000 in use by the head" });
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.deepEqual([task(e).attempts, task(e).infra], [1, 0]);
    assert.match(e.calls.agent[1]!.brief, /port 3000 in use by the head/);
    assert.equal(events(e, "eval.verdict").length, 1, "the failed start produced no verdict");
  });

  test("it does not start on base either: BLOCKED app_failed with class env, after the classification", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.evalScript = () => appFailed;
    let calls = 0;
    e.deps.appSetupRunner = async () => { calls++; return { passed: false, logTail: "registry down" }; };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason, task(e).attempts], ["blocked", "app_failed", 0]);
    assert.ok(calls > 1, "base was retried inside setup_infra_retries before env");
    assert.equal(blockedEvent(e).failure_class, "env");
  });

  test("it starts again on base and on the head: transient, infra+1, and the evaluation runs again", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll as Script;
    e.evalScript = (sha, n) => (n === 1 ? appFailed : { kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") });
    e.deps.appSetupRunner = async () => ({ passed: true, logTail: "" });
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.deepEqual([task(e).attempts, task(e).infra], [0, 1]);
  });
});
