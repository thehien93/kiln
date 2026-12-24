// Child process of claim-processes.test.ts: one worker process on a shared database. Not a test.
import { createInterface } from "node:readline";
import { Store, withFence } from "../store/index.ts";
import { dispatchNext } from "./claim.ts";
import { LIMITS, LEASE_MS } from "./testkit.ts";

const [dbPath, worker, nowMs, mode] = process.argv.slice(2);
if (!dbPath || !worker || !nowMs || !mode) throw new Error("usage: claim-child <db> <worker> <nowMs> <once|drain|die|lock|stale>");
const now = () => new Date(Number(nowMs));
const store = Store.open(dbPath, { clock: now, busyTimeoutMs: 30_000 });
const deps = {
  store, dependsOn: () => [], slotAvailable: () => true, isPaused: () => false, mayDispatch: () => ({ allow: true as const }),
  limits: { global: 1000, perProject: 1000 }, decideLimits: LIMITS, redact: (t: string) => t, leaseMs: LEASE_MS,
};

if (mode === "stale") {
  // Claims one task, reports its token, then sleeps until the parent says "write": the old worker that wakes up after a takeover.
  const lines = createInterface({ input: process.stdin });
  let step = 0;
  let fence = 0;
  lines.on("line", () => {
    step += 1;
    if (step === 1) {
      const c = dispatchNext(deps, worker).claimed;
      fence = c?.fence ?? 0;
      process.stdout.write(`${JSON.stringify({ worker, claimed: c ? [c.task.id] : [], fence })}\n`);
      return;
    }
    let result = "written";
    try {
      withFence(store, "T1", fence, () => store.appendEvent({ taskId: "T1", type: "agent.late-write" }));
    } catch (e) {
      result = (e as { code?: string }).code ?? "error";
    }
    process.stdout.write(`${JSON.stringify({ worker, result })}\n`, () => { store.close(); process.exit(0); });
  });
  process.stdout.write("ready\n");
} else {
// Wait for the parent's "go", so that all children start together.
const rl = createInterface({ input: process.stdin });
rl.once("line", () => {
  rl.close();
  const claimed: string[] = [];
  if (mode === "lock") { // takes the project's slot lock (the parent's has expired by this process's clock) and reports it
    const lock = store.acquireTaskLock(`slots:${worker}`);
    process.stdout.write(`${JSON.stringify({ worker, claimed: [lock.token] })}\n`, () => { store.close(); process.exit(0); });
    return;
  }
  for (;;) {
    const { claimed: c } = dispatchNext(deps, worker);
    if (!c) break;
    claimed.push(c.task.id);
    if (mode === "once" || mode === "die") break;
  }
  process.stdout.write(`${JSON.stringify({ worker, claimed })}\n`, () => {
    store.close();
    process.exit(0); // "die" mode: leaves the lease behind, as a killed worker would
  });
});
process.stdout.write("ready\n");
}
