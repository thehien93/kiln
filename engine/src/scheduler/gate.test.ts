import assert from "node:assert/strict";
import { test } from "node:test";
import type { BreakerDecision } from "../recovery/index.ts";
import { breakerGate } from "./gate.ts";

const closed: BreakerDecision = { status: "closed", streak: null };
const open: BreakerDecision = { status: "open", failureClass: "infra", tasks: ["a", "b", "c"], notice: "3 tasks failed with infra" };
const undecided: BreakerDecision = { status: "undecided", read: 200, notice: "read 200 events without a decision" };

test("closed lets the task go", () => assert.deepEqual(breakerGate(closed), { allow: true }));
test("open stops it and carries the notice", () => assert.deepEqual(breakerGate(open), { allow: false, reason: "breaker-open: 3 tasks failed with infra" }));
test("undecided stops it on its own, with its own reason", () => assert.deepEqual(breakerGate(undecided), { allow: false, reason: "breaker-undecided: read 200 events without a decision" }));
test("a status nobody knows stops it", () => assert.equal(breakerGate({ status: "maybe" } as unknown as BreakerDecision).allow, false));

test("breakerHook reads the project's events: an empty project is closed", async () => {
  const { Store } = await import("../store/index.ts");
  const { breakerHook } = await import("./gate.ts");
  const { tempDb, queued } = await import("./testkit.ts");
  const db = tempDb("gate");
  const store = Store.open(db.path, { clock: () => new Date(0) });
  queued(store, { id: "T1", project: "p", maxRuns: 3 });
  assert.deepEqual(breakerHook(store)(store.getTask("T1")!), { allow: true });
  store.close();
  db.cleanup();
});
