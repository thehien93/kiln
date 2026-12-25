import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { createHeartbeat } from "../scheduler/heartbeat.ts";
import { KEEPALIVE_MS, RunAborted, abortable } from "./abort.ts";
import { runTask } from "./loop.ts";
import { GRADED_RUNS, STEP_MARGIN_MS, VERIFY_STEP_LIMIT_MS, evaluateLimitMs, reviewLimitMs } from "./step-limits.ts";
import { TASK_ID, handoffOf, makeEnv, resultOf, verdictOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const MIN = 60_000;
const LIMIT = 100 * MIN;
const STALL = 5 * MIN;

/** A clock and a keepalive timer that the test drives; the scheduler's real heartbeat watches the beats. */
function rig() {
  let t = 1_000_000;
  let tick: (() => void) | undefined;
  const hb = createHeartbeat({ now: () => t, heartbeatMs: MIN, stallMs: STALL, renew: () => undefined, onRenewError: () => undefined });
  const ctl = new AbortController();
  let beats = 0;
  const d = { signal: ctl.signal, onEvent: () => { beats++; hb.event(); }, now: () => t, every: (_ms: number, fn: () => void) => { tick = fn; return () => { tick = undefined; }; } };
  const advance = (ms: number): void => { for (let left = ms; left > 0; left -= KEEPALIVE_MS) { t += Math.min(KEEPALIVE_MS, left); tick?.(); } };
  return { d, ctl, hb, advance, beats: () => beats, ticking: () => tick !== undefined };
}

describe("the keepalive of a step has an end", () => {
  test("a step that never settles keeps the run alive for its limit only: then the stall watch fires and ends the run", async () => {
    const r = rig();
    const run = abortable(r.d, new Promise<never>(() => undefined), LIMIT);
    const outcome = run.then(() => "returned", (e: unknown) => e);
    r.advance(LIMIT - KEEPALIVE_MS);
    assert.equal(r.hb.stalled(), false, "alive inside the limit");
    assert.ok(r.beats() > 100, `${r.beats()} beats`);
    r.advance(KEEPALIVE_MS + STALL);
    assert.equal(r.hb.stalled(), true, "silent after the limit: a stall");
    assert.equal(r.ticking(), false, "the timer is gone");
    r.ctl.abort(new Error("stalled"));
    assert.ok((await outcome) instanceof RunAborted);
  });

  test("a long step inside its limit is not stopped, and its result is returned", async () => {
    const r = rig();
    let finish!: (v: string) => void;
    const run = abortable(r.d, new Promise<string>((res) => { finish = res; }), LIMIT);
    r.advance(LIMIT - 2 * KEEPALIVE_MS);
    assert.equal(r.hb.stalled(), false);
    finish("done");
    assert.equal(await run, "done");
    assert.equal(r.ticking(), false);
  });

  test("the limit is required and positive", async () => {
    const r = rig();
    await assert.rejects(abortable(r.d, Promise.resolve(1), 0), RangeError);
    await assert.rejects(abortable(r.d, Promise.resolve(1), Number.NaN), RangeError);
  });

  test("the limits are derived from the step's own limits (literals pin them: 15+15 min, 2x10 min extract, 2x10 min integrity, 30 min verify)", () => {
    assert.equal(STEP_MARGIN_MS, 15 * MIN);
    assert.equal(GRADED_RUNS, 2);
    assert.equal(VERIFY_STEP_LIMIT_MS, (2 * (15 + 15 + 20 + 20 + 30) + 15) * MIN, "two graded runs of install, rebuild, extractions, integrity checks and verify");
    const cfg = { limits: { stage_timeout_min: 60 } } as Parameters<typeof evaluateLimitMs>[0];
    assert.equal(evaluateLimitMs(cfg), (15 + 15 + 20 + 20 + 10 + 2 + 60 + 15) * MIN);
    assert.equal(reviewLimitMs(cfg), (60 + 15) * MIN);
  });
});

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const tree = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();
async function env(): Promise<{ e: Env; ctl: AbortController }> {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  const ctl = new AbortController();
  e.deps.signal = ctl.signal;
  e.deps.onEvent = () => undefined;
  e.script = ((i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) })) as Script;
  return { e, ctl };
}
const snap = (e: Env): string => JSON.stringify([e.store.listEvents(TASK_ID), e.store.getTask(TASK_ID), e.store.listRuns(TASK_ID), tree(e.home)]);
const spent = (e: Env): number => e.store.spendWithin({ project: "proj", taskId: TASK_ID, fallbackUsd: e.deps.cfg.limits.run_budget_usd, limit: 100 }).usd;
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

describe("a step left behind by an abort writes nothing", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (r: unknown): void => { unhandled.push(r); };
  afterEach(() => { process.off("unhandledRejection", onUnhandled); unhandled.length = 0; });

  test("a late verify result: no event, no dossier file; a late rejection is not an unhandled rejection", async () => {
    for (const late of ["resolve", "reject"] as const) {
      process.on("unhandledRejection", onUnhandled);
      const { e, ctl } = await env();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      e.verifyScript = async (sha) => { ctl.abort(new Error("shutdown")); await gate; if (late === "reject") throw new Error("docker went away"); return { ...(await import("./test-kit.ts")).PASS, sha }; };
      await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RunAborted);
      const before = snap(e);
      release();
      await settle();
      assert.equal(snap(e), before, `late ${late}`);
      assert.deepEqual(unhandled, [], `late ${late}`);
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a late evaluation (verdict, cost, findings file) writes nothing; the run row stays open and its reservation stays counted", async () => {
    for (const late of ["resolve", "reject"] as const) {
      process.on("unhandledRejection", onUnhandled);
      const { e, ctl } = await env();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let during = -1;
      e.evalScript = async (head) => {
        during = spent(e);
        ctl.abort(new Error("stall"));
        await gate;
        if (late === "reject") throw new Error("container died");
        return { kind: "verdict", verdict: verdictOf(head, "accept"), healthchecks: 1, cleanupFailed: false, costUsd: 77 };
      };
      await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RunAborted);
      assert.ok(during > 0, "a reservation is counted while the evaluation runs");
      const runs = e.store.listRuns(TASK_ID);
      assert.equal(runs.at(-1)!.endedAt, null, "the run row stays open: the recovery at the next start closes it");
      const before = snap(e);
      release();
      await settle();
      assert.equal(snap(e), before, `late ${late}`);
      assert.equal(spent(e), during, "the reserved amount is still counted, and the late cost is not");
      assert.equal(e.store.listEvents(TASK_ID).filter((x) => x.type === "eval.verdict" || x.type === "run.cost" && (x.payload as { usd?: number }).usd === 77).length, 0);
      assert.deepEqual(unhandled, [], `late ${late}`);
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
