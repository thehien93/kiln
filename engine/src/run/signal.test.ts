import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { RunAborted } from "./abort.ts";
import { runTask } from "./loop.ts";
import { TASK_ID, handoffOf, makeEnv, resultOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(): Promise<{ e: Env; ctl: AbortController; beats: { n: number } }> {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  const ctl = new AbortController();
  const beats = { n: 0 };
  e.deps.signal = ctl.signal;
  e.deps.onEvent = () => void beats.n++;
  e.script = ((i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) })) as Script;
  return { e, ctl, beats };
}
const snap = (e: Env): string => JSON.stringify([e.store.listEvents(TASK_ID), e.store.getTask(TASK_ID), e.store.listRuns(TASK_ID)]);
const aborted = (err: unknown): boolean => err instanceof RunAborted;

test("every event of the agent and every event the loop writes itself calls the scheduler's event(), so a living step is not a stall", async () => {
  const { e, beats } = await env();
  await runTask(e.deps);
  const agentEvents = e.store.listEvents(TASK_ID).filter((x) => x.type === "agent.event").length;
  assert.ok(beats.n > 0 && beats.n >= agentEvents, `${beats.n} beats for ${agentEvents} agent events`);
});

test("a stop during a verify returns at once with RunAborted, counts no infra, writes nothing, and the slot is destroyed", async () => {
  const { e, ctl } = await env();
  let before = "";
  e.verifyScript = () => new Promise(() => { before = snap(e); ctl.abort(new Error("shutdown")); });
  await assert.rejects(runTask(e.deps), aborted);
  assert.equal(snap(e), before, "nothing was written after the stop");
  assert.equal(e.calls.destroyed, 1, "the slot is cleaned");
});

test("a stop during an evaluation returns at once with RunAborted and writes nothing", async () => {
  const { e, ctl } = await env();
  let before = "";
  e.evalScript = () => new Promise(() => { before = snap(e); ctl.abort(new Error("stall")); });
  await assert.rejects(runTask(e.deps), aborted);
  assert.equal(snap(e), before);
  assert.equal(e.calls.destroyed, 1);
});

test("a stop during an agent run (the agent reports `aborted`) is RunAborted, not an infrastructure retry", async () => {
  const { e, ctl } = await env();
  e.script = (() => { ctl.abort(new Error("lease lost")); return resultOf({ exitReason: "aborted" } as never); }) as Script;
  const before: string[] = [];
  e.script = ((i) => { ctl.abort(new Error("lease lost")); before.push(snap(e)); return resultOf({ exitReason: "aborted" } as never); }) as Script;
  await assert.rejects(runTask(e.deps), aborted);
  assert.equal(e.store.getTask(TASK_ID)!.infra, 0);
  assert.equal(snap(e), before[0], "the run row and the events are as they were when the abort came");
  assert.equal(e.store.listRuns(TASK_ID).at(-1)!.endedAt, null);
});

test("a signal that is already aborted stops before any step", async () => {
  const { e, ctl } = await env();
  ctl.abort(new Error("shutdown"));
  await assert.rejects(runTask(e.deps), aborted);
  assert.equal(e.calls.agent.length, 0);
});
