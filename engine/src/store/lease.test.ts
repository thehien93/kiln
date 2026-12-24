import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { Store, StoreError, claimLease } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-lease-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const clock = () => new Date(Date.UTC(2026, 0, 1));

test("a claim of a task whose version changed since the snapshot is refused and writes nothing", () => {
  const path = join(dir, "v.sqlite");
  const store = Store.open(path, { clock });
  store.createTask({ id: "T1", project: "p", maxRuns: 3 });
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET status = 'RUNNING', stage = 'implement' WHERE id = 'T1'");
  const input = { taskId: "T1", worker: "w", leaseMs: 1000, expect: { status: "RUNNING", stage: "implement", version: 1 }, guard: () => null };
  raw.exec("UPDATE tasks SET version = 2 WHERE id = 'T1'");
  assert.throws(() => claimLease(store, input), (e) => e instanceof StoreError && e.code === "STALE_TRANSITION");
  const t = store.getTask("T1")!;
  assert.deepEqual([t.leaseOwner, t.fence], [null, 0]);
  assert.equal(store.listEvents("T1").length, 0);
  raw.exec("UPDATE tasks SET version = 1 WHERE id = 'T1'");
  assert.equal(claimLease(store, input).fence, 1, "the same input works once the row is as seen");
  raw.close();
  store.close();
});

test("a task that is not in an active state is never leased without its claim transition", () => {
  const store = Store.open(join(dir, "b.sqlite"), { clock });
  store.createTask({ id: "T1", project: "p", maxRuns: 3 });
  assert.throws(
    () => claimLease(store, { taskId: "T1", worker: "w", leaseMs: 1000, expect: { status: "INTAKE", stage: null, version: 1 }, guard: () => null }),
    (e) => e instanceof StoreError && e.code === "INVALID_ARGUMENT",
  );
  store.close();
});

test("the stage moving from plan to implement between the snapshot and the claim is refused on its own, even with the same status and version", () => {
  const path = join(dir, "s.sqlite");
  const store = Store.open(path, { clock });
  store.createTask({ id: "T1", project: "p", maxRuns: 3 });
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET status = 'RUNNING', stage = 'plan' WHERE id = 'T1'");
  const input = { taskId: "T1", worker: "w", leaseMs: 1000, expect: { status: "RUNNING", stage: "plan", version: 1 }, guard: () => null };
  raw.exec("UPDATE tasks SET stage = 'implement' WHERE id = 'T1'");
  assert.throws(() => claimLease(store, input), (e) => e instanceof StoreError && e.code === "STALE_TRANSITION");
  assert.deepEqual([store.getTask("T1")!.leaseOwner, store.listEvents("T1").length], [null, 0]);
  raw.close();
  store.close();
});
