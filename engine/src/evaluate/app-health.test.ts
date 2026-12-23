import assert from "node:assert/strict";
import { test } from "node:test";
import { HEALTH_POLL_MS, waitHealthy } from "./app-health.ts";
import type { HealthProbe } from "./app-health.ts";

/** A probe on a fake clock: `sleep` moves the clock and nothing else does, so no real time decides any outcome. */
function probe(over: { checks?: boolean[]; running?: boolean[] } = {}): { p: HealthProbe; log: string[] } {
  const log: string[] = [];
  let t = 1_000;
  const checks = [...(over.checks ?? [])];
  const running = [...(over.running ?? [])];
  const p: HealthProbe = {
    now: () => t,
    sleep: async (ms) => { log.push(`sleep ${ms}`); t += ms; },
    running: async () => { log.push("running"); return running.length > 0 ? running.shift()! : true; },
    check: async () => { log.push("check"); return checks.length > 0 ? checks.shift()! : false; },
  };
  return { p, log };
}

test("healthy after failed tries: the exact log is running, check, sleep, running, check ... and ends at the first pass", async () => {
  const { p, log } = probe({ checks: [false, false, true] });
  assert.deepEqual(await waitHealthy(p, 60_000), { state: "healthy", checks: 3 });
  const poll = `sleep ${HEALTH_POLL_MS}`;
  assert.deepEqual(log, ["running", "check", poll, "running", "check", poll, "running", "check"]);
});

test("a start that ended is `ended` at once, before any check: the check never runs against a dead container", async () => {
  const { p, log } = probe({ running: [false] });
  assert.deepEqual(await waitHealthy(p, 60_000), { state: "ended", checks: 0 });
  assert.deepEqual(log, ["running"]);
});

test("a start that ends after some tries is `ended` with the tries it had, not a timeout", async () => {
  const { p } = probe({ running: [true, true, false] });
  assert.deepEqual(await waitHealthy(p, 60_000), { state: "ended", checks: 2 });
});

test("the deadline: a check that keeps failing ends `timed_out`; the last check had its turn and no sleep follows it", async () => {
  const { p, log } = probe();
  const r = await waitHealthy(p, 1_500);
  assert.deepEqual(r, { state: "timed_out", checks: 4 }, "checks at t=0, 500, 1000 and 1500: the one at the deadline still runs");
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 3);
  assert.equal(log[log.length - 1], "check");
});

test("a deadline of 0 still gives one check, and a pass on it is healthy", async () => {
  assert.deepEqual(await waitHealthy(probe({ checks: [true] }).p, 0), { state: "healthy", checks: 1 });
  assert.deepEqual(await waitHealthy(probe().p, 0), { state: "timed_out", checks: 1 });
});
