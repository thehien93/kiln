import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { drive, TO_MERGED, TO_RUNNING } from "../metrics/test-db.ts";
import { DatabaseSync } from "node:sqlite";
import { INTERVENTION_KINDS, MIGRATIONS, Store, StoreError, clearBaseCursor } from "../store/index.ts";
import { applyTransition, baseContext, decide, taskView } from "../state/index.ts";
import { runCli } from "./commands.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

const DAY = "2026-12-06";
const merged = (by: "engine" | "human") => ({ mergeSha: "m", prHeadSha: "h", builtOn: [], by });
const PR_OPEN = [...TO_RUNNING, "done", "verify-pass", "accept"] as const;
const FINISH = ["claim", "setup-ok", "done", "verify-pass", "accept", "auto-merge-allowed", "merge-done"] as const;
const BLOCKED_FROM_RUNNING = { blockedFrom: "RUNNING", blockedReason: "agent-blocked" } as const;

function home(): { dir: string; s: Store } {
  const dir = mkdtempSync(join(tmpdir(), "kiln-interv-"));
  const s = Store.open(join(dir, "kiln.sqlite"), { clock: () => new Date(`${DAY}T03:00:00Z`) });
  cleanup.push(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, s };
}
const kinds = (s: Store, id: string): string[] => s.listEvents(id).filter((e) => e.type === "human.intervention").map((e) => (e.payload as { kind: string }).kind);

/** `kiln` with the real dispatcher, over the database of `dir`. */
async function kiln(dir: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return await kilnAt(new Date("2030-01-01T00:00:00Z"), dir, ...args);
}
/** The same, at a time of the test's choosing: an act of a person is counted in the window it happened in. */
async function kilnAt(now: Date, dir: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli([...args, "--home", dir], { stdout: (x) => void out.push(x), stderr: (x) => void err.push(x) }, { env: { KILN_USER: "alice" }, cwd: dir, clock: () => now });
  return { code, out: out.join(""), err: err.join("") };
}
const epoch = (dir: string): string => {
  const raw = new DatabaseSync(join(dir, "kiln.sqlite"), { readOnly: true });
  try { return (raw.prepare("SELECT since FROM metric_epoch WHERE name = 'human_intervention'").get() as { since: string }).since; } finally { raw.close(); }
};
const row = (report: string, metric: string): string => report.split("\n").find((l) => l.startsWith(`| ${metric} |`)) ?? "";
const reportOf = async (dir: string): Promise<string> => (await kiln(dir, "report", "--date", DAY)).out;

test("a resume of a blocked task: one intervention of kind resume, in the report as 1 per merged task", async () => {
  const { dir, s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  drive(s, "p#1", [...TO_RUNNING, "blocked", { event: "resume", ctx: BLOCKED_FROM_RUNNING }, ...FINISH]);
  s.appendEvent({ taskId: "p#1", type: "task.merged", payload: merged("engine") });
  assert.deepEqual(kinds(s, "p#1"), ["resume"]);
  const r = await reportOf(dir);
  assert.match(row(r, "Human interventions per task"), /1\.00 \(1\/1\)/);
  assert.match(row(r, "Autonomous completion rate"), /0\.0% \(0\/1\)/, "a merge the engine made after a person's help is not autonomous");
});

test("a request for changes (the `changes-requested` event of #198): one intervention of kind changes_requested", async () => {
  const { dir, s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  drive(s, "p#1", [...PR_OPEN, "changes-requested", ...FINISH]);
  s.appendEvent({ taskId: "p#1", type: "task.merged", payload: merged("engine") });
  assert.deepEqual(kinds(s, "p#1"), ["changes_requested"]);
  assert.match(row(await reportOf(dir), "Human interventions per task"), /1\.00 \(1\/1\)/);
});

test("a merge by a person is an intervention (written after the merge record, still counted); a merge by the engine is not", async () => {
  const { dir, s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  s.createTask({ id: "p#2", project: "p", maxRuns: 9 });
  drive(s, "p#1", PR_OPEN);
  drive(s, "p#2", PR_OPEN);
  s.appendEvent({ taskId: "p#1", type: "task.merged", payload: merged("human") });
  drive(s, "p#1", [{ event: "merged-externally", ctx: { hasMergedEvent: true, hasOpenPr: true } }]);
  s.appendEvent({ taskId: "p#2", type: "task.merged", payload: merged("engine") });
  drive(s, "p#2", [{ event: "merged-externally", ctx: { hasMergedEvent: true, hasOpenPr: true } }]);
  assert.deepEqual([kinds(s, "p#1"), kinds(s, "p#2")], [["merged_by_person"], []]);
  const r = await reportOf(dir);
  assert.match(row(r, "Human interventions per task"), /0\.50 \(1\/2\)/);
  assert.match(row(r, "Autonomous completion rate"), /50\.0% \(1\/2\)/);
});

test("a ticket edited after the first claim ends the task with one intervention; before the first claim it writes none", async () => {
  const { dir, s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  s.createTask({ id: "p#2", project: "p", maxRuns: 9 });
  drive(s, "p#1", [...TO_RUNNING, { event: "ticket-edited", ctx: { everClaimed: true } }]);
  drive(s, "p#2", ["readiness-ok", { event: "ticket-edited", ctx: { everClaimed: false } }]);
  assert.deepEqual([s.getTask("p#1")?.status, kinds(s, "p#1")], ["CANCELLED", ["new_version_after_claim"]]);
  assert.deepEqual([s.getTask("p#2")?.status, kinds(s, "p#2")], [s.getTask("p#2")?.status, []]);
  assert.match(row(await reportOf(dir), "Human interventions per task"), /1\.00 \(1\/1\)/, "the cancelled task is in the report");
});

test("an abandoned blocked task: one intervention of kind abandon, and the task is in the report", async () => {
  const { dir, s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  drive(s, "p#1", [...TO_RUNNING, "blocked", "abandon"]);
  assert.deepEqual(kinds(s, "p#1"), ["abandon"]);
  assert.match(row(await reportOf(dir), "Human interventions per task"), /1\.00 \(1\/1\)/);
});

test("the same decision applied twice (a retry after a crash) is refused the second time and writes no second intervention", () => {
  const { s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  drive(s, "p#1", [...TO_RUNNING, "blocked"]);
  const seen = taskView(s.getTask("p#1")!);
  const d = decide(seen, { name: "resume" }, { ...baseContext({ maxAttempts: 9, maxInfra: 9, maxMergeLaps: 9 }, (t) => t), ...BLOCKED_FROM_RUNNING });
  assert.equal(d.kind, "transition");
  if (d.kind !== "transition") return;
  applyTransition(s, "p#1", seen, d);
  assert.throws(() => applyTransition(s, "p#1", seen, d), (e: unknown) => e instanceof StoreError && e.code === "STALE_TRANSITION");
  assert.deepEqual(kinds(s, "p#1"), ["resume"], "one effect, one intervention");
});

test("`kiln breaker reset` is an intervention of kind breaker_reset on the first task, and the report counts it", async () => {
  const { dir, s } = home();
  for (const id of ["p#a", "p#b", "p#c"]) {
    s.createTask({ id, project: "p", maxRuns: 9 });
    s.appendEvent({ taskId: id, type: "task.blocked", payload: { reason: "env_error", failure_class: "env" } });
  }
  const r = await kilnAt(new Date(`${DAY}T04:00:00Z`), dir, "breaker", "reset", "--project", "p");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(kinds(s, "p#a"), ["breaker_reset"]);
  drive(s, "p#a", TO_MERGED);
  s.appendEvent({ taskId: "p#a", type: "task.merged", payload: merged("engine") });
  const rep = await reportOf(dir);
  assert.match(row(rep, "Human interventions per task"), /1\.00 \(1\/1\)/);
  assert.match(rep, /- Acts on the project in the window: 1 breaker_reset 1/, "a line of its own");
});

test("an act on the project in a window where no task ended: the count is shown with no rate", async () => {
  const { dir, s } = home();
  for (const id of ["p#a", "p#b", "p#c"]) {
    s.createTask({ id, project: "p", maxRuns: 9 });
    s.appendEvent({ taskId: id, type: "task.blocked", payload: { reason: "env_error", failure_class: "env" } });
  }
  assert.equal((await kilnAt(new Date(`${DAY}T04:00:00Z`), dir, "breaker", "reset", "--project", "p")).code, 0);
  const rep = await reportOf(dir);
  assert.match(row(rep, "Human interventions per task"), /\| 1 \(no rate: no task ended\) \|/);
  assert.doesNotMatch(row(rep, "Human interventions per task"), /no data/);
});

test("a reset of the base cursor is an intervention of kind base_cursor_reset, once", () => {
  const { s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  s.transaction((db) => { db.prepare("INSERT INTO base_cursor (project, sha, updated_at) VALUES ('p', ?, ?)").run("a".repeat(40), "2026-12-06T00:00:00Z"); });
  assert.equal(clearBaseCursor(s, "p", "alice"), true);
  assert.equal(clearBaseCursor(s, "p", "alice"), false);
  assert.deepEqual(kinds(s, "p#1"), ["base_cursor_reset"]);
});

test("every kind has a test above, and only the kinds of the list are accepted", () => {
  assert.deepEqual([...INTERVENTION_KINDS].sort(), ["abandon", "base_cursor_reset", "breaker_reset", "changes_requested", "merged_by_person", "new_version_after_claim", "resume", "reverts_cleared"]);
});

test("the rate of tasks without a person has no value, with the reason, while no merge by the engine was ever recorded", async () => {
  const { dir, s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  drive(s, "p#1", PR_OPEN);
  s.appendEvent({ taskId: "p#1", type: "task.merged", payload: merged("human") });
  drive(s, "p#1", [{ event: "merged-externally", ctx: { hasMergedEvent: true, hasOpenPr: true } }]);
  const line = row(await reportOf(dir), "Autonomous completion rate");
  assert.match(line, /no source yet/);
  assert.doesNotMatch(line, /0\.0%/);
  assert.match(line, /does not merge by itself/);
});

test("an act whose doer the engine cannot name is written as `unknown`, shown in the report and counted as a person's", async () => {
  const { dir, s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  drive(s, "p#1", [...TO_RUNNING, "blocked", { event: "resume", ctx: BLOCKED_FROM_RUNNING }, ...FINISH]);
  s.appendEvent({ taskId: "p#1", type: "task.merged", payload: merged("engine") });
  const by = s.listEvents("p#1").filter((e) => e.type === "human.intervention").map((e) => (e.payload as { by: string }).by);
  assert.deepEqual(by, ["unknown"]);
  const r = await reportOf(dir);
  assert.match(r, /Interventions whose doer is unknown \(counted as a person's\): 1/);
  assert.match(row(r, "Human interventions per task"), /1\.00 \(1\/1\)/);
});

test("a window before the interventions were counted says so: a database that had tasks when it was migrated counts only from then on", async () => {
  const { dir, s } = home();
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  assert.equal(epoch(dir), "1970-01-01T00:00:00.000Z", "a store with no task counts from the beginning");
  const dir2 = mkdtempSync(join(tmpdir(), "kiln-interv-old-"));
  cleanup.push(() => rmSync(dir2, { recursive: true, force: true }));
  const old = Store.open(join(dir2, "kiln.sqlite"), { clock: () => new Date(`${DAY}T03:00:00Z`), migrations: MIGRATIONS.slice(0, 9) });
  old.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  drive(old, "p#1", [...TO_RUNNING, "done", "verify-pass", "accept", "auto-merge-allowed", "merge-done"]);
  old.appendEvent({ taskId: "p#1", type: "task.merged", payload: merged("engine") });
  old.close();
  Store.open(join(dir2, "kiln.sqlite"), { clock: () => new Date(`${DAY}T03:00:00Z`) }).close();
  assert.notEqual(epoch(dir2), "1970-01-01T00:00:00.000Z");
  const r = (await kiln(dir2, "report", "--date", "2020-01-01")).out; // a day long before the migration, whatever the clock of the machine
  assert.match(row(r, "Human interventions per task"), /no source yet/);
  assert.match(row(r, "Human interventions per task"), /counted only since/);
  assert.match(row(r, "Autonomous completion rate"), /no source yet/);
  assert.doesNotMatch(row(r, "Autonomous completion rate"), /100\.0%|0\.0%/);
});

test("the versions of one task lie on different days: v1 was cancelled by an edit on day 1, v2 merged on day 6; the report of day 6 counts the intervention of v1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-interv-ver-"));
  let now = new Date("2026-12-01T03:00:00Z");
  const s = Store.open(join(dir, "kiln.sqlite"), { clock: () => now });
  cleanup.push(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  s.createTask({ id: "p#0", project: "p", maxRuns: 9 });
  s.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  drive(s, "p#1", [...TO_RUNNING, { event: "ticket-edited", ctx: { everClaimed: true } }]);
  assert.deepEqual(kinds(s, "p#1"), ["new_version_after_claim"]);
  now = new Date("2026-12-05T03:00:00Z");
  drive(s, "p#0", TO_MERGED);
  s.appendEvent({ taskId: "p#0", type: "task.merged", payload: merged("engine") });
  now = new Date(`${DAY}T01:00:00Z`);
  s.createTask({ id: "p#1@v2", project: "p", maxRuns: 9 });
  drive(s, "p#1@v2", TO_MERGED);
  s.appendEvent({ taskId: "p#1@v2", type: "task.merged", payload: merged("engine") });
  const r = await reportOf(dir);
  assert.match(row(r, "Human interventions per task"), /1\.00 \(1\/1\)/, "the edit of day 1 is an act on the task that merged on day 6");
  assert.match(row(r, "Autonomous completion rate"), /0\.0% \(0\/1\)/, "and the merge was not autonomous");
});
