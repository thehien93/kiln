import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { StoreError } from "../store/index.ts";
import { LOCK_METHODS, READ_METHODS, fencedStore, lockedWrite } from "./fenced-store.ts";
import { runTask } from "./loop.ts";
import { TASK_ID, handoffOf, makeEnv, resultOf, seedRunning } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(): Promise<Env> {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  e.script = ((i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) })) as Script;
  return e;
}
/** Everything a write could change, read through the raw store (reads are never fenced). */
const snap = (e: Env): string => {
  const t = e.store.getTask(TASK_ID)!;
  return JSON.stringify([e.store.listEvents(TASK_ID).length, t.status, t.stage, t.attempts, t.infra, e.store.listRuns(TASK_ID).map((r) => [r.id, r.outcome, r.endedAt])]);
};
const lost = (err: unknown): boolean => err instanceof StoreError && err.code === "LEASE_LOST";

/** The lease is lost at `hook`; nothing is written after it; the next worker (same state, the lease held again) finishes the task. */
async function loseAt(set: (e: Env, lose: () => void) => void): Promise<Env> {
  const e = await env();
  let before = "";
  let used = false;
  set(e, () => { if (used) return; used = true; before = snap(e); e.loseLease(); });
  await assert.rejects(runTask(e.deps), lost);
  assert.notEqual(before, "", "the hook ran");
  assert.equal(snap(e), before, "nothing was written after the lease was lost");
  e.regainLease();
  e.onPush = undefined;
  const end = await runTask(e.deps);
  assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
  assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
  return e;
}

describe("a worker that loses its lease writes nothing more, and the next worker goes on from the recorded state", () => {
  test("in the middle of an evaluation", async () => {
    const e = await loseAt((env, lose) => { env.evalScript = (sha) => { lose(); return { kind: "verdict", verdict: { ...env_verdict(sha) }, healthchecks: 1, cleanupFailed: false }; }; });
    assert.equal(e.evalCalls.length, 2, "the verdict that was lost is asked for again, none was recorded");
  });

  test("in the middle of a checkpoint (the agent has run, the engine has not yet recorded its end)", async () => {
    const e = await loseAt((env, lose) => { env.script = (i) => { lose(); return resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) }); }; });
    assert.ok(e.calls.agent.length >= 1);
  });

  test("in the middle of a push", async () => {
    let first = true;
    await loseAt((env, lose) => { env.onPush = () => { if (first) { first = false; lose(); } }; });
  });
});

describe("the fenced store", () => {
  test("every method of the real store is on the read list or is fenced: it throws LEASE_LOST and writes nothing once the lease is gone", async () => {
    const e = await env();
    const raw = e.store;
    const methods = new Set<string>();
    for (let p = Object.getPrototypeOf(raw) as object | null; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
      for (const k of Object.getOwnPropertyNames(p)) if (k !== "constructor" && typeof Object.getOwnPropertyDescriptor(p, k)?.value === "function") methods.add(k);
    }
    assert.ok(methods.size > 20);
    for (const k of [...READ_METHODS, ...LOCK_METHODS]) assert.ok(methods.has(k) || k === "lockTtlMs" /* a getter */, `the read list names ${k}, which the store does not have`);
    let writes = 0;
    const fenced = fencedStore(raw, () => { writes++; throw new StoreError("LEASE_LOST", "gone"); });
    for (const k of methods) {
      if (READ_METHODS.has(k) || LOCK_METHODS.has(k)) continue;
      writes = 0;
      const method = (fenced as unknown as Record<string, unknown>)[k] as () => unknown;
      assert.throws(() => method.call(fenced), lost, `${k} is not fenced`);
      assert.equal(writes, 1, `${k} did not go through write`);
    }
  });

  test("a lock on another key (the project slots at engine start) is taken and released without the task's right to write and outside its transaction", async () => {
    const e = await env();
    let writes = 0;
    const fenced = fencedStore(e.store, (fn) => { writes++; return e.store.transaction(() => fn()); });
    const l = fenced.acquireTaskLock("slots:p");
    assert.equal(fenced.releaseTaskLock(l), true);
    assert.equal(writes, 0, "a lock method does not go through write");
  });

  test("`kiln run` holds `run:<task>`, so the push and the crash recovery can still take the task lock `<task>` (it is not reentrant); a second `kiln run` is refused", async () => {
    const e = await env();
    seedRunning(e, 3);
    const proof = e.store.acquireTaskLock(`run:${TASK_ID}`);
    const write = lockedWrite(e.store, proof);
    const fenced = fencedStore(e.store, write);
    assert.equal(await fenced.withTaskLock(TASK_ID, () => "pushed"), "pushed");
    assert.throws(() => e.store.acquireTaskLock(`run:${TASK_ID}`), (err: unknown) => err instanceof StoreError && err.code === "LOCK_HELD");
    const before = e.store.listEvents(TASK_ID).length;
    write(() => fenced.appendEvent({ taskId: TASK_ID, type: "x.y" }));
    assert.equal(e.store.listEvents(TASK_ID).length, before + 1);
    e.store.releaseTaskLock(proof);
    assert.throws(() => write(() => fenced.appendEvent({ taskId: TASK_ID, type: "x.z" })), (err: unknown) => err instanceof StoreError && err.code === "LOCK_LOST");
  });

  test("a read does not need the lease", async () => {
    const e = await env();
    const fenced = fencedStore(e.store, () => { throw new StoreError("LEASE_LOST", "gone"); });
    assert.equal(fenced.getTask(TASK_ID), undefined);
    assert.deepEqual(fenced.listEvents(TASK_ID), []);
  });
});

import { verdictOf } from "./test-kit.ts";
const env_verdict = (sha: string) => verdictOf(sha, "accept");
