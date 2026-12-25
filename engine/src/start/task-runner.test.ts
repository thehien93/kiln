import assert from "node:assert/strict";
import { test } from "node:test";
import type { Runtime } from "../run/runtime.ts";
import { queued } from "../scheduler/testkit.ts";
import type { RunContext } from "../scheduler/index.ts";
import { makeKit } from "./testkit.ts";
import { runRegistry, taskFileOf, taskRunner } from "./task-runner.ts";

const ctxOf = (k: ReturnType<typeof makeKit>, over: Partial<RunContext> = {}): RunContext => ({
  task: k.store.getTask("p#1")!, worker: "w", signal: new AbortController().signal, event: () => undefined, write: (fn) => fn(),
  slot: { projectId: "p", slotId: "s2" } as RunContext["slot"], ...over,
});
function setup() {
  const k = makeKit();
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  const reg = runRegistry();
  const seen: { open?: Parameters<NonNullable<Parameters<typeof taskRunner>[0]["open"]>>[0]; closed: number } = { closed: 0 };
  const runner = (run: Parameters<typeof taskRunner>[0]["run"]) => taskRunner({
    store: k.store, home: "/h", repo: "/r", baseBranch: "main", env: {}, clock: () => new Date(), notify: () => undefined, registry: reg, finalizePort: async () => ({ client: {} as never, knownSecrets: [] }),
    open: async (o) => { seen.open = o; return { deps: {} as Runtime["deps"], close: () => { seen.closed++; } }; }, run,
  });
  return { k, reg, seen, runner };
}

test("the loop gets the scheduler's store and fence, the pool's slot and the task file of the dossier; the runtime is closed", async () => {
  const { k, seen, runner } = setup();
  const ctx = ctxOf(k);
  await runner(async () => undefined)(ctx);
  assert.equal(seen.open?.store, k.store);
  assert.equal(seen.open?.write, ctx.write);
  assert.equal(seen.open?.slotId, "s2");
  assert.equal(seen.open?.slotIndex, 2, "the ports of the slot follow its number");
  assert.equal(seen.open?.taskFile, taskFileOf("/h", "p", "p#1"));
  assert.equal(seen.closed, 1);
});

test("a task without a slot from the pool is not run and nothing is opened", async () => {
  const { k, seen, runner } = setup();
  await assert.rejects(runner(async () => undefined)(ctxOf(k, { slot: undefined })), /no slot from the pool/);
  assert.equal(seen.open, undefined);
});

test("RunControl.stop aborts the run of that task only, twice is harmless, and an unknown task is a no-op", async () => {
  const { k, reg, runner } = setup();
  let signal: AbortSignal | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const running = runner(async (_d, c) => { signal = c.signal; await gate; })(ctxOf(k));
  while (signal === undefined) await new Promise((r) => setImmediate(r));
  await reg.control.stop("p#other");
  assert.equal(signal.aborted, false);
  await reg.control.stop("p#1");
  await reg.control.stop("p#1");
  assert.equal(signal.aborted, true);
  release();
  await running;
  await reg.control.stop("p#1"); // after the run: nothing to stop
});

test("the shutdown signal of the worker reaches the run, and a finished run is forgotten", async () => {
  const { k, reg, runner } = setup();
  const parent = new AbortController();
  let signal: AbortSignal | undefined;
  await runner(async (_d, c) => { signal = c.signal; parent.abort(); })(ctxOf(k, { signal: parent.signal }));
  assert.equal(signal?.aborted, true);
  await reg.control.stop("p#1");
});

test("the loop's deps carry the signal of the run, the heartbeat of the worker and the Finalize port of the task", async () => {
  const { k, reg } = setup();
  const port = { client: {} as never, knownSecrets: [] };
  const asked: string[] = [];
  const ctl = new AbortController();
  let beats = 0;
  let got: Runtime["deps"] | undefined;
  await taskRunner({
    store: k.store, home: "/h", repo: "/r", baseBranch: "main", env: {}, clock: () => new Date(), notify: () => undefined, registry: reg,
    open: async () => ({ deps: {} as Runtime["deps"], close: () => undefined }),
    finalizePort: async (id) => { asked.push(id); return port; },
    run: async (d) => { got = d; },
  })(ctxOf(k, { signal: ctl.signal, event: () => { beats++; } }));
  assert.deepEqual(asked, ["p#1"]);
  assert.equal(got?.finalize, port);
  got?.onEvent?.();
  assert.equal(beats, 1);
  ctl.abort();
  assert.equal(got?.signal?.aborted, true, "a lost lock or a shutdown aborts the signal the loop stops on");
});
