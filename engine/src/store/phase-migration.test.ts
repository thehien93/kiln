import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { openRead, rig } from "../reconciler/testkit.ts";
import { reconcileTick } from "../reconciler/tick.ts";
import { MIGRATIONS, Store } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-phase-migrate-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A store as it was before #200: 50 finished tasks (a few of each end), one that is alive, no `ticket.phase` marker anywhere. */
function oldStore(path: string): void {
  const old = Store.open(path, { clock: () => new Date("2026-01-01T00:00:00Z"), migrations: MIGRATIONS.slice(0, 8) });
  for (let n = 1; n <= 52; n++) {
    old.createTask({ id: `proj#${n}`, project: "proj", maxRuns: 4 });
    old.appendEvent({ taskId: `proj#${n}`, type: "task.claimed", payload: { worker: "w", leaseUntil: "x" } });
  }
  old.close();
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET status = 'MERGED' WHERE id IN (SELECT id FROM tasks WHERE CAST(substr(id, 6) AS INTEGER) <= 20)");
  raw.exec("UPDATE tasks SET status = 'LEARNING' WHERE CAST(substr(id, 6) AS INTEGER) BETWEEN 21 AND 30");
  raw.exec("UPDATE tasks SET status = 'DONE' WHERE CAST(substr(id, 6) AS INTEGER) BETWEEN 31 AND 50");
  raw.exec("UPDATE tasks SET status = 'CANCELLED' WHERE id = 'proj#52'");
  raw.exec("UPDATE tasks SET status = 'RUNNING', stage = 'implement' WHERE id = 'proj#51'");
  raw.close();
}

test("an old store with 50 finished tasks: no ticket call for them over 3 ticks, a ticket a person reopened stays open, the live task gets its phase once", async () => {
  const path = join(dir, "old.sqlite");
  oldStore(path);
  const r = rig({}, path);
  for (let n = 1; n <= 52; n++) r.state.reads.set(String(n), openRead()); // every ticket is open, reopened ones included
  for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
  const calls = r.log.filter((l) => l.startsWith("ticket.phase") || l.startsWith("ticket.finish"));
  assert.deepEqual(calls, ["ticket.phase 51 claimed"]);
  r.cleanup();
});

test("the first tick after the upgrade says ONCE, from the store and from the store, which merged tasks have a ticket nobody closed; a restart says nothing more", async () => {
  const path = join(dir, "old-notice.sqlite");
  oldStore(path);
  const r = rig({}, path);
  for (let n = 1; n <= 52; n++) r.state.reads.set(String(n), openRead());
  for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
  const notes = r.findings.filter((f) => f.code === "ticket-phase-before-upgrade");
  assert.equal(notes.length, 1, "one finding, not one per task and tick");
  assert.match(notes[0]!.detail, /^50 task\(s\)/);
  assert.ok(notes[0]!.detail.includes("proj#1,"), "it lists the tasks");
  assert.ok(notes[0]!.detail.includes("and 30 more"), "the list is cut, the count is not");
  assert.deepEqual(r.log.filter((l) => /^ticket\.(phase|finish) /.test(l) && Number(/ (\d+)/.exec(l)![1]) <= 50), [], "and nothing is written for them");
  r.cleanup();
  const again = rig({}, path);
  for (let n = 1; n <= 52; n++) again.state.reads.set(String(n), openRead());
  await reconcileTick(again.deps);
  assert.equal(again.findings.filter((f) => f.code === "ticket-phase-before-upgrade").length, 0, "told once for good: a restart does not tell it again");
  again.cleanup();
});

test("a store with no task merged before the upgrade has nothing to tell", async () => {
  const r = rig();
  r.task("proj#1", "RUNNING", { claimed: true });
  r.state.reads.set("1", openRead());
  await reconcileTick(r.deps);
  assert.equal(r.findings.filter((f) => f.code === "ticket-phase-before-upgrade").length, 0);
  r.cleanup();
});
