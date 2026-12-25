import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { RunAborted } from "../run/abort.ts";
import { OOPS_ROLE } from "../run/oops.ts";
import { broken, isRepair, open, snap } from "../run/oops-kit.ts";
import { TASK_ID, resultOf } from "../run/test-kit.ts";
import type { Script } from "../run/test-kit.ts";
import type { Runtime } from "../run/runtime.ts";
import type { RunContext } from "../scheduler/index.ts";
import { runRegistry, taskRunner } from "./task-runner.ts";

afterEach(() => { for (const e of open.splice(0)) e.close(); });

test("an oops run under the engine's task runner: the repair agent stops on the signal of the worker, nothing is written after, the run stays open for the recovery", async () => {
  const { e } = await broken();
  const worker = new AbortController();
  const inner = e.script;
  let before = "";
  e.script = ((i, n) => { if (isRepair(i.brief)) { worker.abort(new Error("lock lost")); before = snap(e); return resultOf({ exitReason: "aborted" } as never); } return (inner as Script)(i, n); }) as Script;
  const run = taskRunner({
    store: e.store, home: e.home, repo: "/r", baseBranch: "main", env: {}, clock: () => new Date(), notify: () => undefined, registry: runRegistry(), finalizePort: async () => ({ client: {} as never, knownSecrets: [] }),
    open: async () => ({ deps: { ...e.deps, signal: undefined }, close: () => undefined }) as unknown as Runtime,
  });
  const ctx = { task: { id: TASK_ID, project: "proj" }, worker: "w", signal: worker.signal, event: () => undefined, write: (fn: () => unknown) => fn(), slot: { projectId: "proj", slotId: "s1" } } as unknown as RunContext;
  await assert.rejects(run(ctx), (err: unknown) => err instanceof RunAborted);
  const call = e.calls.agent.find((i) => isRepair(i.brief))!;
  assert.equal(call.signal?.aborted, true, "the repair agent got a signal that follows the worker's");
  assert.equal(snap(e), before, "nothing is written after the stop");
  assert.deepEqual(e.store.listRuns(TASK_ID).filter((r) => r.role === OOPS_ROLE).map((r) => r.endedAt), [null]);
});
