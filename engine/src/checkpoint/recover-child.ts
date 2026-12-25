// Child process of recover-busy.test.ts: one engine process on a shared database. Not a test.
// "hold": takes `run:<task>` like a live `kiln run`, reports ready, and waits until the parent kills it.
// "recover": runs the real recoverCrashedRuns for the runs that have no assignment (no slot, no git) and prints what it did.
import { writeFileSync } from "node:fs";
import { Store } from "../store/index.ts";
import { recoverCrashedRuns } from "./recover.ts";
import type { RecoverContext } from "./recover.ts";

const [mode, dbPath, taskId, marker] = process.argv.slice(2);
if (!mode || !dbPath || !taskId) throw new Error("usage: recover-child <hold|recover> <db> <task> [marker]");
const store = Store.open(dbPath, { clock: () => new Date(), busyTimeoutMs: 30_000 });

if (mode === "hold") {
  store.acquireTaskLock(`run:${taskId}`);
  if (marker) writeFileSync(marker, "ready\n");
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(cell, 0, 0, 60_000);
} else {
  const ctx = {
    store, clock: () => new Date(), project: {}, tmpDir: "", home: "", redact: (t: string) => t,
    pushFor: () => { throw new Error("a run without an assignment pushes nothing"); },
    slots: { list: async () => [], destroy: async () => undefined },
  } as unknown as RecoverContext;
  const report = await recoverCrashedRuns(ctx);
  process.stdout.write(`${JSON.stringify(report.outcomes.map((o) => ({ runId: o.runId, action: o.action, why: o.why ?? null })))}\n`);
  store.close();
}
