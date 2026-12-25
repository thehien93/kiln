import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { CheckpointError } from "../checkpoint/index.ts";
import { PublishError } from "../publish/index.ts";
import { refTip } from "./facts.ts";
import { runTask } from "./loop.ts";
import { TASK_ID, makeEnv, seedRunning } from "./test-kit.ts";
import type { Env, Options } from "./test-kit.ts";
import { move } from "./transition.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
/** A task that is VERIFYING with a head the engine has no verify result for (the state after a crash between two writes). */
async function verifying(o: Options = {}): Promise<Env> {
  const e = await makeEnv({ steps: 3, ...o });
  open.push(e);
  seedRunning(e, 20);
  move(e.deps, "done", { newStepsDone: false });
  assert.equal(e.store.getTask(TASK_ID)!.status, "VERIFYING");
  return e;
}
const task = (e: Env) => e.store.getTask(TASK_ID)!;
const events = (e: Env, type: string) => e.store.listEvents(TASK_ID).filter((x) => x.type === type);

describe("VERIFYING with a head that has no verify result (the catch of verifyStep)", () => {
  test("an infrastructure error leaves the state VERIFYING, counts infra once, no attempt, writes run.infra, and blocks as infra at max_infra_retries", async () => {
    const e = await verifying();
    const seen: { status: string; infra: number; attempts: number; infraEvents: number }[] = [];
    const max = e.deps.cfg.limits.max_infra_retries;
    e.verifyScript = (_s, n) => {
      // L144: a loop that does not count infra would call verify for ever; fail the test instead of hanging it.
      if (n > max + 2) assert.fail(`verify was called ${n} times: the infra ceiling of ${max} did not stop the loop`);
      const t = task(e);
      seen.push({ status: t.status, infra: t.infra, attempts: t.attempts, infraEvents: events(e, "run.infra").length });
      throw new Error("docker daemon went away");
    };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "max_infra_retries"], end.detail);
    assert.equal(seen.length, max);
    assert.deepEqual(seen[1], { status: "VERIFYING", infra: 1, attempts: 0, infraEvents: 1 }, "after the first failure: same state, infra 1, no attempt");
    assert.equal(task(e).attempts, 0);
    assert.equal(task(e).infra, max);
    assert.equal(events(e, "run.infra").length, max);
    assert.equal(e.evalCalls.length, 0, "an evaluator is never paid for a head that was not verified");
    const blocked = events(e, "task.blocked").at(-1)!.payload as { failure_class: string };
    assert.equal(blocked.failure_class, "infra");
  });

  test("a policy error blocks at once with reason policy, a config error with reason config, and neither counts infra", async () => {
    for (const [reason, error] of [["policy", new CheckpointError("BAD_STEP_ID", "hostile")], ["config", new PublishError("TOKEN_CONFIG", "no token")]] as const) {
      const e = await verifying();
      e.verifyScript = () => { throw error; };
      const end = await runTask(e.deps);
      assert.deepEqual([end.status, end.reason], ["blocked", reason], end.detail);
      assert.equal(task(e).infra, 0);
      assert.equal(e.calls.verify.length, 1);
    }
  });

  test("a bug of the engine (a TypeError from verify) is not infrastructure: runTask rejects, nothing is counted, nothing is retried", async () => {
    const e = await verifying();
    e.verifyScript = () => { throw new TypeError("x is not a function"); };
    await assert.rejects(runTask(e.deps), TypeError);
    assert.equal(task(e).infra, 0);
    assert.equal(task(e).status, "VERIFYING");
    assert.equal(events(e, "run.infra").length, 0);
    assert.equal(e.calls.verify.length, 1);
  });
});

describe("the base moves between two runs of the engine (spec 2, P10: the verdict is graded against THIS base)", () => {
  const graded = (base: string) => ({ base, grader: "0".repeat(40), touched: false, failed: "none", changed: [], changedTotal: 0, baseRun: { verifyId: "v-b", passed: true, stage: "verify", outcome: "passed", reason: "ok" }, graderRefLeft: false });
  const seed = async (e: Env, base: string): Promise<string> => {
    const head = (await refTip(e.git.engineGit, e.deps.cfg.ref)) ?? e.deps.cfg.baseSha;
    e.store.appendEvent({ taskId: TASK_ID, type: "run.verified", payload: { sha: head, passed: true, stage: "verify", reason: "ok", result: { passed: true, tiers: [{ tier: "V1", status: "pass" }] }, grading: graded(base) } });
    return head;
  };

  test("a pass graded against another base is graded again; one graded against this base is not", async () => {
    const moved = await verifying();
    const head = await seed(moved, "f".repeat(40));
    await runTask(moved.deps);
    assert.equal(moved.calls.verify[0], head, "graded again before anything else, because a restart fetched a newer base");
    const same = await verifying();
    const kept = await seed(same, same.deps.cfg.baseSha);
    await runTask(same.deps);
    assert.ok(!same.calls.verify.includes(kept), "control: the pass for this base is used as it is");
  });
});
