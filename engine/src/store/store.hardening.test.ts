import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";
import { Store, StoreError, type StoreErrorCode } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-store-hard-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
let path = "";
let store: Store;
const clock = () => new Date(Date.UTC(2026, 0, 1));
beforeEach(() => {
  path = join(dir, `db-${n++}.sqlite`);
  store = Store.open(path, { clock });
});

function throwsCode(fn: () => unknown, code: StoreErrorCode): void {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof StoreError, `expected StoreError, got ${String(err)}`);
    assert.equal(err.code, code);
    return;
  }
  assert.fail(`expected ${code}`);
}

test("AC1: REPLACE, INSERT OR REPLACE, ON CONFLICT DO UPDATE, UPDATE and DELETE cannot change events or handoffs", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 1 });
  const run = store.reserveRun("T1", "implementer");
  const ev = store.appendEvent({ taskId: "T1", type: "original" });
  store.recordHandoff({ taskId: "T1", number: 1, runId: run.id, path: "orig", checksum: "orig" });
  store.close();
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys = ON");
  const forgedHandoff = (cols: string, vals: string) =>
    `INSERT OR REPLACE INTO handoffs (${cols}) VALUES (${vals}, ${run.id}, 'forged', 'forged', 'x')`;
  const sqls = [
    `INSERT OR REPLACE INTO events (seq, task_id, type, payload, at) VALUES (${ev.seq}, 'T1', 'forged', 'null', 'x')`,
    `REPLACE INTO events (seq, task_id, type, payload, at) VALUES (${ev.seq}, 'T1', 'forged', 'null', 'x')`,
    `INSERT INTO events (seq, task_id, type, payload, at) VALUES (${ev.seq}, 'T1', 'forged', 'null', 'x') ON CONFLICT(seq) DO UPDATE SET type = 'forged'`,
    forgedHandoff("task_id, number, run_id, path, checksum, at", "'T1', 1"),
    forgedHandoff("rowid, task_id, number, run_id, path, checksum, at", "1, 'T1', 2"),
    `INSERT INTO handoffs (task_id, number, run_id, path, checksum, at) VALUES ('T1', 1, ${run.id}, 'forged', 'forged', 'x') ON CONFLICT(task_id, number) DO UPDATE SET checksum = 'forged'`,
    "UPDATE events SET type = 'forged'",
    "DELETE FROM events",
    "UPDATE handoffs SET checksum = 'forged'",
    "DELETE FROM handoffs",
  ];
  for (const recursive of ["OFF", "ON"]) {
    raw.exec(`PRAGMA recursive_triggers = ${recursive}`);
    for (const sql of sqls) assert.throws(() => raw.exec(sql), /append-only/, `${recursive}: ${sql}`);
  }
  assert.deepEqual(raw.prepare("SELECT type FROM events").all().map((r) => ({ ...r })), [{ type: "original" }]);
  assert.deepEqual(raw.prepare("SELECT checksum FROM handoffs").all().map((r) => ({ ...r })), [{ checksum: "orig" }]);
  raw.exec("INSERT INTO events (task_id, type, payload, at) VALUES ('T1', 'next', 'null', 'x')");
  raw.close();
  const again = Store.open(path, { clock });
  assert.deepEqual(again.listEvents("T1").map((e) => e.type), ["original", "next"]);
  again.close();
});

test("reconcilePush: remote missing is its own outcome and leaves state alone", () => {
  store.beginPush("p", "r", "s1");
  store.promotePush("p", "r");
  assert.equal(store.reconcilePush("p", "r", null).outcome, "missing");
  store.beginPush("p", "r", "s2");
  const res = store.reconcilePush("p", "r", null);
  assert.equal(res.outcome, "missing");
  assert.deepEqual([res.state.pendingPushSha, res.state.lastPushedSha], ["s2", "s1"]);
});

test("push path: foreign head, adopt it, then beginPush works", () => {
  store.beginPush("p", "r", "A");
  store.promotePush("p", "r");
  store.beginPush("p", "r", "B");
  assert.equal(store.reconcilePush("p", "r", "P").outcome, "foreign");
  assert.equal(store.getPushState("p", "r").pendingPushSha, "B");
  throwsCode(() => store.beginPush("p", "r", "C"), "PUSH_PENDING");
  const s = store.adoptRemote("p", "r", "P");
  assert.deepEqual([s.pendingPushSha, s.lastPushedSha], [null, "P"]);
  assert.equal(store.beginPush("p", "r", "C").lastPushedSha, "P");
});

test("push path: branch missing, adopt null, then beginPush uses the empty lease", () => {
  store.beginPush("p", "r", "A");
  store.promotePush("p", "r");
  store.beginPush("p", "r", "B");
  assert.equal(store.reconcilePush("p", "r", null).outcome, "missing");
  const s = store.adoptRemote("p", "r", null);
  assert.deepEqual([s.pendingPushSha, s.lastPushedSha], [null, null]);
  assert.deepEqual(store.beginPush("p", "r", "C"), { project: "p", ref: "r", pendingPushSha: "C", lastPushedSha: null });
});

test("push path: pending A landed and a person pushed P on top, adopt P, beginPush", () => {
  store.beginPush("p", "r", "A");
  assert.equal(store.reconcilePush("p", "r", "P").outcome, "foreign");
  assert.equal(store.getPushState("p", "r").pendingPushSha, "A");
  store.adoptRemote("p", "r", "P");
  assert.deepEqual(store.beginPush("p", "r", "C"), { project: "p", ref: "r", pendingPushSha: "C", lastPushedSha: "P" });
  throwsCode(() => store.adoptRemote("p", "r", ""), "INVALID_ARGUMENT");
});

test("withTaskLock keeps the lease alive past the ttl while the callback runs", async () => {
  const live = () => new Date();
  const a = Store.open(path, { clock: live, lockTtlMs: 300 });
  const b = Store.open(path, { clock: live, lockTtlMs: 300 });
  await a.withTaskLock("T1", async () => {
    await new Promise((r) => setTimeout(r, 1000)); // more than three leases
    throwsCode(() => b.acquireTaskLock("T1"), "LOCK_HELD");
  });
  b.releaseTaskLock(b.acquireTaskLock("T1"));
  a.close();
  b.close();
});

test("withTaskLock tells the callback the lock was lost, then rejects with LOCK_LOST", async () => {
  let offset = 0;
  const jump = () => new Date(Date.UTC(2026, 0, 1) + offset);
  const a = Store.open(path, { clock: jump, lockTtlMs: 300 });
  const b = Store.open(path, { clock: jump, lockTtlMs: 300 });
  let sawAbort = false;
  const p = a.withTaskLock("T1", async (_lock, signal) => {
    // Same tick: no renew can run between the clock jump and the takeover.
    offset += 60_000;
    b.acquireTaskLock("T1");
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => {
        sawAbort = true;
        resolve();
      });
      setTimeout(resolve, 3000);
    });
  });
  await assert.rejects(p, (e) => e instanceof StoreError && e.code === "LOCK_LOST");
  assert.equal(sawAbort, true);
  throwsCode(() => b.acquireTaskLock("T1"), "LOCK_HELD"); // a's release did not free b's lock
  a.close();
  b.close();
});
