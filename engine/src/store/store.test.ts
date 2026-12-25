import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";
import { MIGRATIONS, Store, StoreError, type StoreErrorCode } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-store-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
let tick = 0;
const clock = () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000);
let path = "";
let store: Store;
beforeEach(() => {
  tick = 0;
  path = join(dir, `db-${n++}.sqlite`);
  store = Store.open(path, { clock });
});

function throwsCode(fn: () => unknown, code: StoreErrorCode): StoreError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof StoreError, `expected StoreError, got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`expected ${code}`);
}

test("clock is injected: timestamps are deterministic", () => {
  const t = store.createTask({ id: "T1", project: "p", maxRuns: 2 });
  assert.equal(t.createdAt, "2026-01-01T00:00:00.000Z");
  const run = store.reserveRun("T1", "implementer");
  assert.equal(run.reservedAt, "2026-01-01T00:00:01.000Z");
});

test("tasks carry status and counters; runs counter only moves through reserveRun", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 3 });
  store.setTaskStatus("T1", "RUNNING");
  store.incrementCounter("T1", "attempts");
  store.incrementCounter("T1", "infra");
  store.incrementCounter("T1", "infra");
  store.reserveRun("T1", "planner");
  const t = store.getTask("T1");
  assert.deepEqual([t?.status, t?.attempts, t?.infra, t?.runs, t?.maxRuns], ["RUNNING", 1, 2, 1, 3]);
  throwsCode(() => store.createTask({ id: "T1", project: "p", maxRuns: 1 }), "TASK_EXISTS");
  throwsCode(() => store.setTaskStatus("nope", "X"), "TASK_NOT_FOUND");
});

test("events: ids and order come from the store", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 1 });
  const a = store.appendEvent({ taskId: "T1", type: "a", payload: { x: 1 } });
  const b = store.appendEvent({ taskId: "T1", type: "b" });
  assert.ok(b.seq > a.seq);
  assert.deepEqual(store.listEvents("T1").map((e) => e.type), ["a", "b"]);
  assert.deepEqual(store.listEvents("T1", a.seq).map((e) => e.type), ["b"]);
  assert.deepEqual(store.listEvents("T1")[0]?.payload, { x: 1 });
});

test("AC1: events and handoffs reject UPDATE and DELETE at the database", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 1 });
  const run = store.reserveRun("T1", "implementer");
  store.appendEvent({ taskId: "T1", type: "a" });
  store.recordHandoff({ taskId: "T1", number: 1, runId: run.id, path: "handoffs/1.json", checksum: "abc" });
  store.close();
  const raw = new DatabaseSync(path);
  for (const sql of [
    "UPDATE events SET type = 'x'",
    "DELETE FROM events",
    "UPDATE handoffs SET checksum = 'x'",
    "DELETE FROM handoffs",
  ]) {
    assert.throws(() => raw.exec(sql), /append-only/, sql);
  }
  assert.equal((raw.prepare("SELECT count(*) AS c FROM events").get() as { c: number }).c, 1);
  raw.close();
});

test("handoff index: stores number, run id, path and checksum only; no duplicates; run must belong to task", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 2 });
  store.createTask({ id: "T2", project: "p", maxRuns: 2 });
  const r1 = store.reserveRun("T1", "implementer");
  const r2 = store.reserveRun("T2", "implementer");
  const h = store.recordHandoff({ taskId: "T1", number: 1, runId: r1.id, path: "p/1.json", checksum: "sha256:1" });
  assert.deepEqual(Object.keys(h).sort(), ["at", "checksum", "number", "path", "runId", "taskId"]);
  throwsCode(() => store.recordHandoff({ taskId: "T1", number: 1, runId: r1.id, path: "x", checksum: "y" }), "HANDOFF_EXISTS");
  throwsCode(() => store.recordHandoff({ taskId: "T1", number: 2, runId: r2.id, path: "x", checksum: "y" }), "SQLITE");
  assert.equal(store.listHandoffs("T1").length, 1);
});

test("reserveRun stops at max_runs and leaves no extra row", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 2 });
  assert.equal(store.reserveRun("T1", "planner").seq, 1);
  assert.equal(store.reserveRun("T1", "implementer").seq, 2);
  const err = throwsCode(() => store.reserveRun("T1", "evaluator"), "MAX_RUNS_EXCEEDED");
  assert.equal(err.details.maxRuns, 2);
  assert.equal(store.listRuns("T1").length, 2);
  throwsCode(() => store.reserveRun("nope", "x"), "TASK_NOT_FOUND");
  assert.equal(store.finishRun(1, "done").outcome, "done");
});

test("AC3: push state is kept per (project, ref)", () => {
  store.beginPush("p", "kiln/T1", "aaa");
  store.beginPush("p", "kiln/T1-reflect", "bbb");
  store.beginPush("q", "kiln/T1", "ccc");
  store.promotePush("p", "kiln/T1");
  assert.deepEqual(store.getPushState("p", "kiln/T1"), { project: "p", ref: "kiln/T1", pendingPushSha: null, lastPushedSha: "aaa" });
  assert.deepEqual(store.getPushState("p", "kiln/T1-reflect").pendingPushSha, "bbb");
  assert.deepEqual(store.getPushState("p", "kiln/T1-reflect").lastPushedSha, null);
  assert.deepEqual(store.getPushState("q", "kiln/T1").pendingPushSha, "ccc");
  assert.deepEqual(store.getPushState("p", "never"), { project: "p", ref: "never", pendingPushSha: null, lastPushedSha: null });
  throwsCode(() => store.promotePush("p", "never"), "NO_PENDING_PUSH");
});

test("beginPush while another push is pending: same sha is a retry, different sha throws and keeps the old value", () => {
  store.beginPush("p", "r", "old");
  assert.equal(store.beginPush("p", "r", "old").pendingPushSha, "old");
  const err = throwsCode(() => store.beginPush("p", "r", "new"), "PUSH_PENDING");
  assert.equal(err.details.pendingPushSha, "old");
  assert.equal(store.getPushState("p", "r").pendingPushSha, "old");
});

test("reconcilePush implements the H7 rules", () => {
  store.beginPush("p", "r", "s1");
  assert.equal(store.reconcilePush("p", "r", "s1").outcome, "promoted");
  assert.equal(store.getPushState("p", "r").lastPushedSha, "s1");
  assert.equal(store.reconcilePush("p", "r", "s1").outcome, "clean");
  store.beginPush("p", "r", "s2");
  assert.equal(store.reconcilePush("p", "r", "s1").outcome, "cleared");
  assert.equal(store.getPushState("p", "r").pendingPushSha, null);
  assert.equal(store.getPushState("p", "r").lastPushedSha, "s1");
  store.beginPush("p", "r", "s3");
  const foreign = store.reconcilePush("p", "r", "zzz");
  assert.equal(foreign.outcome, "foreign");
  assert.equal(store.getPushState("p", "r").pendingPushSha, "s3");
  store.beginPush("p", "fresh", "f1");
  assert.equal(store.reconcilePush("p", "fresh", null).outcome, "cleared");
});

test("opening a database from a newer version fails with SCHEMA_TOO_NEW and leaves it untouched", () => {
  store.close();
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA user_version = 99");
  raw.close();
  const err = throwsCode(() => Store.open(path, { clock }), "SCHEMA_TOO_NEW");
  assert.deepEqual([err.details.found, err.details.supported], [99, MIGRATIONS.length]);
  const after = new DatabaseSync(path);
  assert.equal((after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 99);
  after.close();
});

test("versioned migrations: a later version upgrades in place and an older build then refuses the file", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 1 });
  store.close();
  const v2 = [...MIGRATIONS, { version: MIGRATIONS.length + 1, sql: "ALTER TABLE tasks ADD COLUMN note TEXT;" }];
  const upgraded = Store.open(path, { clock, migrations: v2 });
  assert.equal(upgraded.getTask("T1")?.id, "T1");
  upgraded.close();
  throwsCode(() => Store.open(path, { clock }), "SCHEMA_TOO_NEW");
});

test("a failing migration rolls back and reports MIGRATION_FAILED", () => {
  const bad = [...MIGRATIONS, { version: MIGRATIONS.length + 1, sql: "CREATE TABLE ok_before (a); SELECT * FROM missing_table_xyz;" }];
  const p = join(dir, "bad.sqlite");
  throwsCode(() => Store.open(p, { clock, migrations: bad }), "MIGRATION_FAILED");
  const good = Store.open(p, { clock });
  good.close();
  const raw = new DatabaseSync(p);
  assert.equal(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'ok_before'").get(), undefined);
  raw.close();
});

test("task lock: a live holder blocks, release frees, fencing token increases", () => {
  const l1 = store.acquireTaskLock("T1");
  throwsCode(() => store.acquireTaskLock("T1"), "LOCK_HELD");
  assert.equal(store.releaseTaskLock(l1), true);
  const l2 = store.acquireTaskLock("T1");
  assert.ok(l2.token > l1.token);
  assert.equal(store.releaseTaskLock(l1), false, "a stale token must not release the new holder");
  throwsCode(() => store.acquireTaskLock("T1"), "LOCK_HELD");
});

test("task lock: an expired lease is taken over and the old holder learns it lost the lock", () => {
  const short = Store.open(path, { clock, lockTtlMs: 1000 });
  const old = short.acquireTaskLock("T1");
  tick += 5; // clock jumps past the lease
  const next = short.acquireTaskLock("T1");
  assert.ok(next.token > old.token);
  throwsCode(() => short.renewTaskLock(old), "LOCK_LOST");
  short.renewTaskLock(next);
  short.close();
});

test("withTaskLock releases on success and on error", async () => {
  assert.equal(await store.withTaskLock("T1", () => 7), 7);
  await assert.rejects(store.withTaskLock("T1", () => { throw new Error("boom"); }), /boom/);
  store.releaseTaskLock(store.acquireTaskLock("T1"));
});

test("listBusyTaskIds: a live lease, an open run and a busy status each count; an expired lease, a finished run, an idle task and another project do not", () => {
  for (const id of ["lease-live", "lease-old", "run-open", "run-done", "idle", "status"]) store.createTask({ id, project: "p", maxRuns: 5 });
  store.createTask({ id: "other", project: "q", maxRuns: 5 });
  store.reserveRun("run-open", "implementer");
  store.finishRun(store.reserveRun("run-done", "implementer").id, "done");
  store.reserveRun("other", "implementer");
  const db = new DatabaseSync(path);
  db.exec("UPDATE tasks SET lease_owner = 'w', lease_until = '2099-01-01T00:00:00.000Z' WHERE id = 'lease-live'");
  db.exec("UPDATE tasks SET lease_owner = 'w', lease_until = '2000-01-01T00:00:00.000Z' WHERE id = 'lease-old'");
  db.exec("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'status'");
  db.close();
  assert.deepEqual(store.listBusyTaskIds("p"), ["lease-live", "run-open", "status"]);
});
