import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { AGENT_EVENT, readAssignment } from "../checkpoint/index.ts";
import { runGit } from "../git/index.ts";
import { PublishError } from "../publish/index.ts";
import { COST_EVENT } from "./limits.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { FAIL, REF, TASK_ID, handoffOf, makeEnv, resultOf, seedRunning } from "./test-kit.ts";
import type { Env, Options, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(o: Options = {}): Promise<Env> {
  const e = await makeEnv(o);
  open.push(e);
  return e;
}
/** The agent of run n completes `plan[n]` steps; the last handoff says done. */
const doing = (...plan: string[][]): Script => (input, n) => {
  const done = plan[n - 1] ?? [];
  return resultOf({ handoff: handoffOf(input, { completed_steps: done, status: n === plan.length ? "done" : "partial" }) });
};
const tip = async (e: Env): Promise<string> => (await runGit(["rev-parse", REF], { gitDir: e.git.engineGit })).stdout.toString().trim();
const task = (e: Env) => e.store.getTask(TASK_ID)!;

describe("a task over several runs", () => {
  test("a fake agent finishes five steps in two runs; each run starts from the previous checkpoint", async () => {
    const e = await env({ steps: 5 });
    e.script = doing(["plan#1", "plan#2", "plan#3"], ["plan#4", "plan#5"]);
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["done", "complete"]);
    assert.equal(task(e).status, "PR_OPEN"); // spec 4.2: the evaluator accepts, then PR_OPEN (week 1 stopped at AWAIT_HUMAN)
    assert.equal(task(e).runs, 3); // two implement runs and one evaluate run
    assert.equal(e.calls.agent.length, 2);
    const h1 = e.calls.checkpoints[0]!;
    assert.equal(h1.assignedSha, e.base);
    assert.equal(e.calls.prepare[1], await tip(e).then(async () => (await runGit(["rev-parse", `${REF}~1`], { gitDir: e.git.engineGit })).stdout.toString().trim()));
    assert.equal(e.calls.checkpoints[1]!.assignedSha, e.calls.prepare[1]);
    assert.equal(e.calls.destroyed, 1, "the slot is released when the loop ends");
  });

  test("progress.json lists the steps the engine confirmed, not the ones the agent claimed", async () => {
    const e = await env({ steps: 2 });
    e.script = (input) => resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
    e.deps.cfg.limits.max_attempts = 1;
    const end = await runTask(e.deps);
    assert.equal(end.reason, "max_attempts", "done was claimed, but plan#2 is not done: another run, then the limit");
    assert.equal(task(e).attempts, 1);
  });

  test("a verify that fails keeps the step pending and costs an attempt", async () => {
    const e = await env({ steps: 1, limits: { max_attempts: 2 } });
    e.script = doing(["plan#1"], ["plan#1"], ["plan#1"]);
    e.verifyScript = () => FAIL;
    const end = await runTask(e.deps);
    assert.equal(end.reason, "max_attempts");
    assert.equal(task(e).attempts, 2);
    assert.equal(task(e).runs, 2);
  });

  test("the brief and the agent input carry K, the verify command and the explicit env", async () => {
    const e = await env({ steps: 1 });
    e.script = doing(["plan#1"]);
    await runTask(e.deps);
    const input = e.calls.agent[0]!;
    assert.match(input.brief, /K = 3/);
    assert.match(input.brief, /Skill kit\/skills\/execute\/SKILL\.md/);
    assert.ok(input.allowedTools?.includes("Bash(scripts/verify:*)"));
    assert.equal(input.env["HOME"], "/home/kiln");
    assert.equal(input.env["MODEL_KEY"], "k-0123456789");
    assert.ok(input.timeoutMs <= 60 * 60_000);
  });

  test("the assignment is recorded before the agent is spawned", async () => {
    const e = await env({ steps: 1 });
    let seen: unknown;
    e.script = (input) => {
      seen = readAssignment(e.store, TASK_ID, e.store.listRuns(TASK_ID)[0]!.id);
      return resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
    };
    await runTask(e.deps);
    assert.equal((seen as { assignedSha: string }).assignedSha, e.base);
  });

  test("instruction files the checkpoint put back (H8a) are recorded as evidence of the run", async () => {
    const e = await env({ steps: 1 });
    e.restores = [{ path: "AGENTS.override.md", action: "removed", reason: "instruction-file" }];
    e.script = doing(["plan#1"]);
    await runTask(e.deps);
    const file = `${e.deps.dossier.root}/evidence/run-r-0001/h8a-restores.json`;
    assert.match(readFileSync(file, "utf8"), /AGENTS\.override\.md/);
  });

  test("the cost of a run is recorded", async () => {
    const e = await env({ steps: 1 });
    e.script = (input) => resultOf({ costUsd: 0.5, handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
    await runTask(e.deps);
    assert.equal(e.store.listEvents(TASK_ID).filter((x) => x.type === COST_EVENT).length, 1);
  });
});

describe("limits end the task with a clear status", () => {
  test("max_runs", async () => {
    const e = await env({ steps: 5, limits: { max_runs: 2 } });
    e.script = (input, n) => resultOf({ handoff: handoffOf(input, { completed_steps: [`plan#${n}`] }) });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "max_runs"]);
    assert.equal(task(e).status, "BLOCKED");
    assert.equal(e.calls.agent.length, 2);
  });

  test("max_attempts: runs that finish nothing", async () => {
    const e = await env({ steps: 3, limits: { max_attempts: 2 } });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "max_attempts"]);
    assert.equal(e.calls.agent.length, 2);
  });

  test("budget: the task stops once its budget is spent, also after a run the agent could not stop", async () => {
    const e = await env({ steps: 5, limits: { task_budget_usd: 4, run_budget_usd: 3 } });
    e.script = (input) => resultOf({ costUsd: 5, handoff: handoffOf(input, { completed_steps: ["plan#1"] }) });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "budget"]);
    assert.equal(e.calls.agent.length, 1);
  });

  test("the budget of a run is cut to what the task has left", async () => {
    const e = await env({ steps: 5, limits: { task_budget_usd: 4, run_budget_usd: 3 } });
    e.script = (input, n) => resultOf({ costUsd: 2.5, handoff: handoffOf(input, { completed_steps: [`plan#${n}`] }) });
    await runTask(e.deps);
    assert.deepEqual(e.calls.agent.map((i) => i.budgetUsd), [3, 1.5]);
  });

  test("an agent that stops for its budget blocks the task (policy), after its work is checkpointed", async () => {
    const e = await env({ steps: 5 });
    e.script = () => resultOf({ exitReason: "budget_exceeded", detail: "budget exceeded" });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "budget"]);
    assert.equal(e.calls.checkpoints.length, 1);
    assert.equal(e.calls.checkpoints[0]!.handoff, null);
  });

  test("timeout: timed-out runs are infrastructure retries with backoff, bounded by max_infra_retries", async () => {
    const e = await env({ steps: 5, limits: { max_infra_retries: 3 } });
    e.script = () => resultOf({ exitReason: "timed_out", detail: "over the limit" });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "max_infra_retries"]);
    assert.deepEqual(e.calls.sleeps, [10_000, 20_000, 40_000]);
    assert.equal(task(e).attempts, 0, "infrastructure retries are not attempts");
  });

  test("the time the run already used is taken off the agent's timeout", async () => {
    const e = await env({ steps: 5, limits: { stage_timeout_min: 10 } });
    let t = 1_000_000;
    e.deps.now = () => t;
    e.onPrepare = () => { t += 4 * 60_000; };
    e.script = (input) => resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1", "plan#2", "plan#3", "plan#4", "plan#5"], status: "done" }) });
    await runTask(e.deps);
    assert.equal(e.calls.agent[0]!.timeoutMs, 6 * 60_000);
  });
});

describe("what the exit reason decides", () => {
  test("config_error is an environment problem: stop at once, no retry, no checkpoint", async () => {
    const e = await env();
    e.script = () => resultOf({ exitReason: "config_error", detail: "unknown model" });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "env_error"]);
    assert.equal(e.calls.agent.length, 1);
    assert.equal(e.calls.checkpoints.length, 0);
    assert.deepEqual(e.calls.sleeps, []);
  });

  test("cli_start_failed is the same", async () => {
    const e = await env();
    e.script = () => resultOf({ exitReason: "cli_start_failed", detail: "not installed" });
    assert.equal((await runTask(e.deps)).reason, "env_error");
  });

  test("context_exceeded costs one attempt and the next run is briefed by a crash handoff", async () => {
    const e = await env({ steps: 1 });
    e.script = (input, n) => n === 1 ? resultOf({ exitReason: "context_exceeded", detail: "too long" }) : resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
    const end = await runTask(e.deps);
    assert.equal(end.status, "done");
    assert.equal(task(e).attempts, 1);
    assert.match(e.calls.agent[1]!.brief, /run bị ngắt: context_exceeded/);
  });

  test("a stalled run is an infrastructure retry, and its work is not lost", async () => {
    const e = await env({ steps: 1 });
    e.script = (input, n) => n === 1 ? resultOf({ exitReason: "stalled" }) : resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
    const end = await runTask(e.deps);
    assert.equal(end.status, "done");
    assert.equal(task(e).infra, 1);
    assert.deepEqual(e.calls.sleeps, [10_000]);
    assert.equal(e.calls.checkpoints[0]!.handoff, null, "a wip-crash checkpoint");
  });

  test("blocked and replan handoffs stop the task with the agent's reason", async () => {
    for (const status of ["blocked", "replan"] as const) {
      const e = await env();
      e.script = (input) => resultOf({ handoff: handoffOf(input, { status, blocker: "need a person", summary: "s" }) });
      const end = await runTask(e.deps);
      assert.equal(end.status, "blocked");
      assert.equal(end.reason, status === "blocked" ? "handoff_blocked" : "replan");
      assert.match(end.detail, /need a person/);
    }
  });

  test("an invalid handoff is a crash handoff, and the next brief says so", async () => {
    const e = await env({ steps: 1 });
    e.script = (input, n) => n === 1 ? resultOf({ exitReason: "output_invalid", rawHandoff: "{}" }) : resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
    await runTask(e.deps);
    assert.doesNotMatch(e.calls.agent[0]!.brief, /previous run's handoff was not valid/);
    assert.match(e.calls.agent[1]!.brief, /previous run's handoff was not valid/);
  });

  test("a push someone else moved is not retried: the task is blocked for a person", async () => {
    const e = await env();
    e.pushStatus = "foreign";
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "push_foreign"]);
  });
});

describe("a push the publish guard blocked (#80)", () => {
  for (const code of ["CI_PATH_BLOCKED", "SECRET_FOUND", "UNSCANNABLE", "RANGE_TOO_LARGE"] as const) {
    test(`${code} blocks the task by policy: no infra count, no retry, never done`, async () => {
      const e = await env({ steps: 1 });
      e.script = doing(["plan#1"]);
      e.pushError = new PublishError(code, "push blocked: test");
      const end = await runTask(e.deps);
      assert.deepEqual([end.status, end.reason], ["blocked", "policy"]);
      assert.match(end.detail, new RegExp(`PublishError: push blocked`));
      assert.equal(task(e).infra, 0);
      assert.equal(task(e).status, "BLOCKED");
      assert.equal(e.calls.agent.length, 1, "not retried");
      assert.equal(e.calls.verify.length, 0, "a head that was never pushed is not graded");
    });
  }

  test("a transient push error on the last run is pushed again from engine.git: no new agent run, then done", async () => {
    const e = await env({ steps: 1 });
    e.script = doing(["plan#1"]);
    e.pushError = new PublishError("RATE_LIMITED", "slow down", { retryable: true });
    e.pushErrorCount = 1;
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["done", "complete"]);
    assert.equal(task(e).infra, 1, "the failed push is one infra retry");
    assert.equal(e.calls.agent.length, 1, "the checkpointed head is pushed, not redone");
    assert.deepEqual(e.calls.pushes, [await tip(e)]);
    assert.equal(e.store.getPushState("proj", REF).lastPushedSha, await tip(e));
  });

  test("a push that keeps failing transiently ends blocked at max_infra_retries with the last reason, never done", async () => {
    const e = await env({ steps: 1, limits: { max_infra_retries: 3 } });
    e.script = doing(["plan#1"]);
    e.pushError = new PublishError("RATE_LIMITED", "slow down", { retryable: true });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "max_infra_retries"]);
    assert.match(end.detail, /RATE_LIMITED|slow down/);
    assert.equal(task(e).infra, 3);
    assert.equal(e.calls.pushes.length, 2, "one failed checkpoint push, then the two re-pushes");
    assert.equal(e.calls.agent.length, 1);
  });

  test("a policy error on the re-push blocks at once, without another infra count", async () => {
    const e = await env({ steps: 1 });
    e.script = doing(["plan#1"]);
    e.pushError = new PublishError("RATE_LIMITED", "slow down", { retryable: true });
    e.pushErrorCount = 1;
    e.deps.workspace.push = async () => { throw new PublishError("SECRET_FOUND", "push blocked: 1 possible secret"); };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"]);
    assert.equal(task(e).infra, 1, "only the first transient failure");
  });

  test("a foreign remote found on the re-push blocks for a person", async () => {
    const e = await env({ steps: 1 });
    e.script = doing(["plan#1"]);
    e.pushError = new PublishError("RATE_LIMITED", "slow down", { retryable: true });
    e.pushErrorCount = 1;
    e.deps.workspace.push = async () => ({ status: "foreign", remoteHead: null, state: { project: "proj", ref: REF, pendingPushSha: null, lastPushedSha: null } });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "push_foreign"]);
  });

  test("done needs the push state to name the head", async () => {
    const e = await env({ steps: 1 });
    e.script = doing(["plan#1"]);
    const orig = e.deps.workspace.checkpoint;
    e.deps.workspace.checkpoint = async (req) => {
      const r = await orig(req);
      return { ...r, push: { status: "unchanged", head: r.head, reconcile: "clean" } };
    };
    // The checkpoint and the re-push both report a push that the store never recorded.
    e.pushStatus = "foreign";
    e.deps.workspace.push = async (_req, head) => ({ status: "unchanged", head, reconcile: "clean" });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "head_not_pushed"]);
  });

  test("a recovery that failed on a policy error blocks with the policy reason", async () => {
    const e = await env();
    e.startupReport = () => ({ outcomes: [{ taskId: TASK_ID, runId: 1, action: "failed", error: new PublishError("SECRET_FOUND", "push blocked: 1 possible secret") }], orphanSlots: [] });
    seedRunning(e, 20);
    await recoverEngine(e.deps);
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"]);
    assert.equal(e.calls.prepare.length, 0);
  });
});

describe("a push the engine configured wrongly (#82)", () => {
  for (const code of ["REF_NOT_ALLOWED", "INVALID_ARGUMENT", "TOKEN_CONFIG"] as const) {
    test(`${code} on the checkpoint blocks with reason config: no infra count, no retry`, async () => {
      const e = await env({ steps: 1 });
      e.script = doing(["plan#1"]);
      e.pushError = new PublishError(code, "bad setup");
      const end = await runTask(e.deps);
      assert.deepEqual([end.status, end.reason], ["blocked", "config"]);
      assert.match(end.detail, /PublishError: bad setup/);
      assert.equal(task(e).infra, 0);
      assert.equal(task(e).status, "BLOCKED");
      assert.equal(e.calls.agent.length, 1, "not retried");
    });

    test(`${code} on the re-push blocks with reason config`, async () => {
      const e = await env({ steps: 1 });
      e.script = doing(["plan#1"]);
      e.pushError = new PublishError("RATE_LIMITED", "slow down", { retryable: true });
      e.pushErrorCount = 1;
      e.deps.workspace.push = async () => { throw new PublishError(code, "bad setup"); };
      const end = await runTask(e.deps);
      assert.deepEqual([end.status, end.reason], ["blocked", "config"]);
      assert.equal(task(e).infra, 1, "only the first transient failure");
    });
  }

  test("a recovery that failed on a config error blocks with reason config", async () => {
    const e = await env();
    e.startupReport = () => ({ outcomes: [{ taskId: TASK_ID, runId: 1, action: "failed", error: new PublishError("TOKEN_CONFIG", "no key") }], orphanSlots: [] });
    seedRunning(e, 20);
    await recoverEngine(e.deps);
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "config"]);
    assert.equal(e.calls.prepare.length, 0);
  });

  test("a recovery that failed on a transient error stays recovery_failed", async () => {
    const e = await env();
    e.startupReport = () => ({ outcomes: [{ taskId: TASK_ID, runId: 1, action: "failed", error: new PublishError("RATE_LIMITED", "slow") }], orphanSlots: [] });
    seedRunning(e, 20);
    await recoverEngine(e.deps);
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "recovery_failed"]);
  });
});

describe("infrastructure failures", () => {
  test("a verify container failure is infrastructure, never a fail: retried, counted, then the step is done", async () => {
    const e = await env({ steps: 1 });
    e.script = doing(["plan#1"]);
    e.verifyScript = (_s, n) => { if (n === 1) throw new Error("docker did not answer"); return { ...FAIL, ...{ passed: true, outcome: "passed" as const, evidence: { state: "valid" as const, result: { passed: true, tiers: [{ tier: "V1" as const, status: "pass" as const }] } } } }; };
    const end = await runTask(e.deps);
    assert.equal(end.status, "done");
    assert.equal(task(e).infra, 1);
    assert.equal(task(e).attempts, 0);
    assert.equal(e.calls.agent.length, 1, "the head is graded again without another agent run");
  });

  test("an error that is not policy is counted until max_infra_retries, never retried forever", async () => {
    const e = await env({ steps: 1, limits: { max_infra_retries: 2 } });
    e.prepareResult = undefined;
    e.deps.workspace.prepare = async () => { throw new Error("No space left on device"); };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "max_infra_retries"]);
    assert.equal(e.calls.agent.length, 0);
  });

  test("an install failure is not classified in week 1: the task is blocked with the reason", async () => {
    const e = await env({ steps: 1 });
    e.script = doing(["plan#1"]);
    e.verifyScript = () => ({ ...FAIL, stage: "install", reason: "install exited 1" });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "setup_failed"]);
  });

  test("a setup failure before the spawn blocks the task and nothing is spawned", async () => {
    const e = await env({ setup: "make setup" });
    e.prepareResult = { ok: false, kind: "setup_failed", detail: "setup exited 2", steps: ["kill", "setup"] };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "setup_failed"]);
    assert.equal(e.calls.agent.length, 0);
  });

  test("a guardrail finding in the pre-spawn scan is a policy block", async () => {
    const e = await env();
    e.prepareResult = { ok: false, kind: "guardrail", detail: "AGENTS.md imports docs/evil.md", steps: [] };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"]);
    assert.equal(e.calls.agent.length, 0);
  });
});

describe("pause and restart", () => {
  test("a kill switch stops the next spawn; the task keeps its state and runs again after the switch is gone", async () => {
    const e = await env({ steps: 2 });
    e.script = (input, n) => resultOf({ handoff: handoffOf(input, { completed_steps: [`plan#${n}`], status: n === 2 ? "done" : "partial" }) });
    e.onPrepare = () => { if (e.calls.prepare.length === 1) e.setSwitch({ name: "pause", source: "kiln pause", at: "t", by: "ann" }); };
    const first = await runTask(e.deps);
    assert.deepEqual([first.status, first.reason], ["paused", "kill_switch"]);
    assert.equal(e.calls.agent.length, 0, "the switch set while the workspace was made stops the spawn that was about to happen");
    assert.equal(task(e).runs, 0, "no run was reserved for it");
    assert.equal(task(e).status, "RUNNING");
    e.setSwitch(undefined);
    e.onPrepare = undefined;
    assert.equal((await runTask(e.deps)).status, "done");
  });

  test("a switch set between runs stops the loop before the next prepare", async () => {
    const e = await env({ steps: 3 });
    e.script = (input, n) => { if (n === 1) e.setSwitch({ name: "pause", source: "kiln pause", at: "t", by: "ann" }); return resultOf({ handoff: handoffOf(input, { completed_steps: [`plan#${n}`] }) }); };
    const end = await runTask(e.deps);
    assert.equal(end.status, "paused");
    assert.equal(e.calls.agent.length, 1);
    assert.equal(e.calls.prepare.length, 1);
  });

  test("a task blocked by a limit stays blocked when run again, and nothing is spawned", async () => {
    const e = await env({ steps: 5, limits: { max_runs: 1 } });
    await runTask(e.deps);
    const before = [task(e).attempts, task(e).infra, task(e).runs];
    const again = await runTask(e.deps);
    assert.deepEqual([again.status, again.reason], ["blocked", "max_runs"]);
    assert.deepEqual([task(e).attempts, task(e).infra, task(e).runs], before);
    assert.equal(e.calls.agent.length, 1);
  });

  test("after a kill, running again continues from the last checkpoint", async () => {
    const e = await env({ steps: 5 });
    e.script = (input, n) => {
      if (n === 2) throw new TypeError("the process was killed here");
      return resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1", "plan#2"] }) });
    };
    await assert.rejects(runTask(e.deps), /killed here/);
    const h1 = await tip(e);
    assert.equal(e.calls.prepare[1], h1);
    e.script = (input) => resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#3", "plan#4", "plan#5"], status: "done" }) });
    await recoverEngine(e.deps);
    const end = await runTask(e.deps);
    assert.equal(end.status, "done");
    assert.equal(e.calls.prepare[2], h1, "the next run starts at the checkpoint, not at the base");
    assert.equal(e.calls.startup, 1, "recovery runs at engine start, never inside runTask");
  });

  test("a failed recovery stops the loop with a visible reason", async () => {
    const e = await env();
    e.startupReport = () => ({ outcomes: [{ taskId: TASK_ID, runId: 1, action: "failed", error: new Error("docker down") }], orphanSlots: [] });
    seedRunning(e, 20);
    await recoverEngine(e.deps);
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "recovery_failed"]);
    assert.match(end.detail, /docker down/);
    assert.equal(e.calls.prepare.length, 0);
  });
});

test("agent stream lines recorded as events carry the AGENT_EVENT type", () => {
  assert.equal(AGENT_EVENT, "agent.event");
});
