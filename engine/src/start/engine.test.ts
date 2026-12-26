import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { listEngineEvents } from "../store/index.ts";
import { makeRunning, queued } from "../scheduler/testkit.ts";
import { EngineStartError, bounded, makeKit, run, until } from "./testkit.ts";

test("start order: config, lock, recovery, leftover slots, the first tick, and only then the first dispatch", async () => {
  const k = makeKit();
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  const code = await bounded(run(k.options({ runTask: async (c) => { k.log.push(`dispatch:${c.task.id}`); k.ctl.abort(); } })), "engine");
  assert.equal(code, 0);
  const order = k.log.filter((l) => l !== "tick");
  assert.deepEqual(order, ["config", "stage:config", "stage:lock", "recover", "stage:recovery", "slots", "stage:slots", "stage:first-tick", "stage:dispatch", "dispatch:p#1", "stage:stopped"]);
  assert.equal(k.log.indexOf("tick") + 1, k.log.indexOf("stage:first-tick"), "the first tick ran in the start order, before the stage that opens dispatch");
  assert.ok(k.log.indexOf("tick") < k.log.indexOf("dispatch:p#1"), "the first tick came before the first dispatch");
  k.store.close();
});

test("a second engine on the same project is refused with the holder named, and it did no recovery", async () => {
  const k = makeKit();
  const first = run(k.options({ runTask: async () => undefined, recover: async () => { k.log.push("recover"); await new Promise((r) => setTimeout(r, 50)); } }));
  await until(() => k.log.includes("recover"), "recovery started");
  const second = makeKit("p");
  const other = second.options();
  const clash = { ...other, store: k.store, checkConfig: async () => { second.log.push("config"); return []; } };
  try {
    await assert.rejects(bounded(run(clash), "second"), (e: unknown) => e instanceof EngineStartError && e.code === "LOCKED" && /pid \d+ on /.test(e.message));
    assert.deepEqual(second.log.filter((l) => l === "recover" || l === "slots"), [], "the second engine did not recover or touch slots");
  } finally {
    k.ctl.abort(); // a failed assertion must not leave the first engine running
    await bounded(first, "first");
  }
  k.store.close();
});

test("a configuration problem refuses the start before the lock is taken", async () => {
  const k = makeKit();
  await assert.rejects(run(k.options({ checkConfig: async () => ["ANTHROPIC_API_KEY is not set"] })), (e: unknown) => e instanceof EngineStartError && e.code === "CONFIG" && /ANTHROPIC_API_KEY/.test(e.message));
  assert.deepEqual(k.log, []);
  k.ctl.abort(); // the lock is free: a later engine starts and stops at once
  assert.equal(await bounded(run(k.options()), "later engine"), 0);
  k.store.close();
});

test("a failed tick and a failed worker are engine events, and the engine goes on", async () => {
  const k = makeKit();
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  let ticks = 0;
  await bounded(run(k.options({
    tick: async () => { if (++ticks === 1) throw new Error("tracker is down"); if (ticks === 3) k.ctl.abort(); },
    runTask: async () => { throw new Error("worker blew up"); },
  })), "engine");
  const kinds = listEngineEvents(k.store, "p", 50).events.map((e) => `${e.kind}:${e.text}`);
  assert.ok(kinds.some((x) => /^tick\.failed:Error: tracker is down/.test(x)), kinds.join("\n"));
  assert.ok(kinds.some((x) => /^worker\.failed:Error: worker blew up/.test(x)), kinds.join("\n"));
  assert.ok(ticks >= 3, "the tick ran again after it failed");
  k.store.close();
});

test("a failed recovery refuses the start: nothing is dispatched and the lock is released", async () => {
  const k = makeKit();
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  await assert.rejects(run(k.options({ recover: async () => { throw new Error("db locked"); }, runTask: async () => { k.log.push("dispatch"); } })), (e: unknown) => e instanceof EngineStartError && e.code === "RECOVERY");
  assert.ok(!k.log.includes("dispatch") && !k.log.includes("tick"));
  k.ctl.abort();
  assert.equal(await bounded(run(k.options()), "next engine"), 0);
  k.store.close();
});

test("shutdown: no new dispatch, a running task sees the signal, its slot is released, exit 0, lock released", async () => {
  const k = makeKit();
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  queued(k.store, { id: "p#2", project: "p", maxRuns: 5 });
  const started: string[] = [];
  const done = run(k.options({
    runTask: async (c) => { started.push(c.task.id); await new Promise<void>((r) => c.signal.addEventListener("abort", () => r(), { once: true })); },
    workers: { concurrency: 1 },
  }));
  await until(() => started.length > 0, "a task started");
  assert.deepEqual(k.pool.holders(), [started[0]]);
  k.ctl.abort();
  assert.equal(await bounded(done, "shutdown"), 0);
  assert.deepEqual(started.length, 1, "the second task was never dispatched");
  assert.deepEqual(k.pool.holders(), [], "every slot is released");
  assert.doesNotThrow(() => k.store.releaseTaskLock(k.store.acquireTaskLock("slots:p")), "the project lock is free");
  k.store.close();
});

test("a runner that ignores the shutdown does not hold the process: after stopMs the slots are released and an event says so", async () => {
  const k = makeKit();
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  let running = false;
  const done = run(k.options({
    stopMs: 50,
    runTask: async () => { running = true; await new Promise<void>(() => undefined); },
    workers: { abortGraceMs: 10_000 },
  }));
  await until(() => running, "the runner started");
  k.ctl.abort();
  assert.equal(await bounded(done, "late shutdown"), 0);
  assert.deepEqual(k.pool.holders(), []);
  assert.ok(listEngineEvents(k.store, "p", 10).events.some((e) => e.kind === "shutdown.late"));
  k.store.close();
});

test("a refused worker option ends the start with that error and stops the tick loop: the process is not left half running", async () => {
  const k = makeKit();
  let ticks = 0;
  await assert.rejects(bounded(run(k.options({ tick: async () => { ticks++; }, workers: { concurrency: 99 } })), "engine"), RangeError);
  const seen = ticks;
  await new Promise((r) => setTimeout(r, 60)); // tickMs is 5: a loop that kept running would tick about 12 times
  assert.equal(ticks, seen, "no tick after the engine ended");
  assert.doesNotThrow(() => k.store.releaseTaskLock(k.store.acquireTaskLock("slots:p")), "the project lock is free");
  k.store.close();
});

test("each pass runs the unfinished finalizations after the tick, also before the first dispatch; a failing one is an engine event and the passes go on", async () => {
  const k = makeKit();
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  let n = 0;
  await bounded(run(k.options({
    finalizePass: async () => { k.log.push("finalize"); if (++n === 1) throw new Error("github is down"); if (n === 3) k.ctl.abort(); },
    runTask: async () => { k.log.push("dispatch"); },
  })), "engine");
  const first = k.log.indexOf("finalize");
  assert.equal(k.log[first - 1], "tick", "after a tick");
  assert.ok(first < k.log.indexOf("dispatch"), "before the first dispatch");
  assert.ok(n >= 3, "the pass came again after a failure");
  assert.ok(listEngineEvents(k.store, "p", 20).events.some((e) => e.kind === "finalize.failed" && /github is down/.test(e.text)));
  k.store.close();
});

test("through the engine, the workers give back the slot (releaseLeft is called by runWorkers) of a task that left the slot states, and keeps the slot of one that still needs it", async () => {
  const k = makeKit();
  k.store.createTask({ id: "p#1", project: "p", maxRuns: 5 }); // INTAKE: no slot needed, and nobody claims it
  makeRunning(k.store, "p#2"); // RUNNING: keeps its slot
  assert.equal((await k.pool.acquire("p#1")).kind, "acquired");
  assert.equal((await k.pool.acquire("p#2")).kind, "acquired");
  let ticks = 0;
  let seen: string[] = [];
  await bounded(run(k.options({ tick: async () => { if (++ticks === 2) { seen = [...k.pool.holders()]; k.ctl.abort(); } }, runTask: async () => undefined, workers: { concurrency: 1 }, stopMs: 500 })), "engine");
  assert.deepEqual(seen, ["p#2"], "before the second pass only the running task holds a slot");
  const events = listEngineEvents(k.store, "p", 20).events.map((e) => e.kind);
  assert.ok(!events.includes("slots.release-failed"), events.join(","));
  k.store.close();
});

test("many passes do not leave a listener behind on the signal of the engine, (the finished passes are not kept either)", async () => {
  const k = makeKit();
  const targets = new Set<AbortSignal>();
  const original = AbortSignal.prototype.addEventListener;
  AbortSignal.prototype.addEventListener = function (this: AbortSignal, ...a: Parameters<AbortSignal["addEventListener"]>) { if (a[0] === "abort") targets.add(this); return original.apply(this, a); };
  const counts: number[] = [];
  let n = 0;
  try {
    await bounded(run(k.options({
      finalizePass: async () => {
        if (++n % 100 === 0) counts.push(Math.max(0, ...[...targets].map((t) => getEventListeners(t, "abort").length)));
        if (n === 300) k.ctl.abort();
      },
      runTask: async () => undefined,
    })), "engine");
  } finally {
    AbortSignal.prototype.addEventListener = original;
  }
  assert.ok(n >= 300);
  assert.ok(counts.length >= 3 && counts[2]! <= counts[0]!, `listeners on the engine's signal after 100, 200, 300 passes: ${counts.join(", ")} (it must not grow with the passes)`);
  k.store.close();
});
