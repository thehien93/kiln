import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { reserveWithBudget } from "../budget/index.ts";
import { resolveLimits } from "../contract/index.ts";
import { BUDGET_REFILL_EVENT, Store } from "./index.ts";

// The refill of a task budget (spec 4.2 line 326) is counted by the ONE reader of task spend, `spendWithin`: runs and costs after it count, the daily budget does not move.
const dir = mkdtempSync(join(tmpdir(), "kiln-refill-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
let store: Store;
// One instant for every write: the baseline must not depend on timestamps.
beforeEach(() => { store = Store.open(join(dir, `db-${n++}.sqlite`), { clock: () => new Date(Date.UTC(2026, 0, 1)) }); store.createTask({ id: "T1", project: "p", maxRuns: 20 }); });
const scope = { project: "p", fallbackUsd: 5, limit: 100 } as const;
const spendOf = (taskId?: string) => store.spendWithin({ ...scope, ...(taskId === undefined ? {} : { taskId }) });
function run(usd: number): number {
  const r = reserveWithBudget({ store, limits: resolveLimits({}), project: "p", taskId: "T1", now: new Date(), activeSwitch: () => undefined, role: "implementer" });
  assert.equal(r.allowed, true);
  const run = (r as { run: { id: number } }).run;
  store.appendEvent({ taskId: "T1", runId: run.id, type: "run.cost", payload: { usd } });
  store.finishRun(run.id, "done");
  return run.id;
}
const refill = (afterRunId: number): void => void store.appendEvent({ taskId: "T1", type: BUDGET_REFILL_EVENT, payload: { afterRunId } });

test("without a refill every run counts", () => {
  run(3); run(4);
  assert.equal(spendOf("T1").usd, 7);
});

test("after a refill the task has spent nothing, a later run counts, the day and the project still count everything", () => {
  const last = (run(3), run(4));
  refill(last);
  assert.equal(spendOf("T1").usd, 0);
  run(2);
  assert.equal(spendOf("T1").usd, 2);
  assert.equal(spendOf().usd, 9, "the daily budget is never refilled");
});

test("a cost event of no run counts only when it is written after the refill (same timestamp)", () => {
  run(3);
  store.appendEvent({ taskId: "T1", type: "run.cost", payload: { usd: 6 } });
  refill(1);
  assert.equal(spendOf("T1").usd, 0);
  store.appendEvent({ taskId: "T1", type: "run.cost", payload: { usd: 1.5 } });
  assert.equal(spendOf("T1").usd, 1.5);
});

test("the newest refill counts, an older one does not come back", () => {
  const a = run(3);
  refill(a);
  const b = run(4);
  refill(b);
  assert.equal(spendOf("T1").usd, 0);
});

test("a refill that is not well formed refills nothing (fail closed)", () => {
  run(3);
  store.appendEvent({ taskId: "T1", type: BUDGET_REFILL_EVENT, payload: { afterRunId: "all" } });
  store.appendEvent({ taskId: "T1", type: BUDGET_REFILL_EVENT, payload: null });
  assert.equal(spendOf("T1").usd, 3);
});
