import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { MIGRATIONS, Store } from "./index.ts";
import { baseContext, decide, taskView } from "../state/index.ts";
import { REDACT } from "../state/test-kit.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-migrate-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const clock = () => new Date(Date.UTC(2026, 0, 1));

function v1Database(path: string): void {
  const v1 = Store.open(path, { clock, migrations: MIGRATIONS.slice(0, 1) });
  for (const id of ["A", "B", "C"]) v1.createTask({ id, project: "p", maxRuns: 4 });
  v1.reserveRun("A", "implementer");
  v1.appendEvent({ taskId: "B", type: "task.blocked", payload: { reason: "agent-blocked", detail: "d" } });
  v1.close();
  // week 1 states and counters, written the way week 1 did (this test is in store/, where raw SQL is allowed)
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET status = 'RUNNING', attempts = 1, infra = 1 WHERE id = 'A'; UPDATE tasks SET status = 'BLOCKED' WHERE id = 'B'; UPDATE tasks SET status = 'AWAIT_HUMAN' WHERE id = 'C'");
  raw.close();
}

test("a version 1 database with week 1 rows migrates in place and the rows keep working", () => {
  const path = join(dir, "v1.sqlite");
  v1Database(path);
  const raw = new DatabaseSync(path);
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
  raw.close();

  const s = Store.open(path, { clock });
  const a = s.getTask("A");
  assert.deepEqual([a?.status, a?.attempts, a?.infra, a?.runs, a?.maxRuns], ["RUNNING", 1, 1, 1, 4]);
  assert.deepEqual([a?.stage, a?.resumeStage, a?.mergeLaps, a?.leaseOwner, a?.leaseUntil, a?.version, a?.ticketHash, a?.prNumber], ["implement", null, 0, null, null, 1, null, null]);
  for (const id of ["B", "C"]) {
    const t = s.getTask(id);
    assert.deepEqual([t?.stage, t?.resumeStage, t?.mergeLaps, t?.version], [null, null, 0, 1], id);
  }
  assert.deepEqual([s.getTask("B")?.status, s.getTask("C")?.status], ["BLOCKED", "AWAIT_HUMAN"]);
  assert.equal(s.listEvents("B")[0]?.type, "task.blocked");
  assert.equal(s.listRuns("A").length, 1);

  // the migrated rows are valid input for the machine
  const ctx = baseContext({ maxAttempts: 9, maxInfra: 9, maxMergeLaps: 9 }, REDACT);
  const running = s.getTask("A");
  assert.ok(running);
  assert.equal(decide(taskView(running), { name: "done" }, ctx).kind, "transition");
  const blocked = s.getTask("B");
  assert.ok(blocked);
  const resumed = decide(taskView(blocked), { name: "resume" }, ctx);
  assert.ok(resumed.kind === "transition" && resumed.to === "QUEUED");
  const awaiting = s.getTask("C");
  assert.ok(awaiting);
  assert.equal(decide(taskView(awaiting), { name: "review-allows" }, ctx).kind, "transition");
  s.close();
});

test("migrating twice changes nothing, and the new columns reject values outside the contract", () => {
  const path = join(dir, "twice.sqlite");
  v1Database(path);
  Store.open(path, { clock }).close();
  const again = Store.open(path, { clock });
  assert.equal(again.getTask("A")?.stage, "implement");
  again.close();
  const raw = new DatabaseSync(path);
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  for (const bad of ["stage = 'deploy'", "resume_stage = 'later'", "merge_laps = -1", "version = 0", "pr_number = 0"]) {
    assert.throws(() => raw.exec(`UPDATE tasks SET ${bad} WHERE id = 'A'`), /constraint/i, bad);
  }
  raw.close();
});

test("a week 1 row with a status that is not a state still migrates and is readable; only new writes are checked", () => {
  const path = join(dir, "odd.sqlite");
  const v1 = Store.open(path, { clock, migrations: MIGRATIONS.slice(0, 1) });
  v1.createTask({ id: "X", project: "p", maxRuns: 1 });
  v1.close();
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET status = 'SOMETHING_OLD'");
  raw.close();
  const s = Store.open(path, { clock });
  assert.equal(s.getTask("X")?.status, "SOMETHING_OLD");
  s.close();
});
