import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { buildSnapshot, dayWindow, loadStatus, loadWindow, openReadOnly, renderStatus } from "../metrics/index.ts";
import { writeBudgetSnapshot } from "../budget/index.ts";
import { pause } from "../run/switches.ts";
import { budgetLines } from "./status-budget.ts";
import { drive, reserve, TO_MERGED, TO_RUNNING, TO_BLOCKED } from "../metrics/test-db.ts";
import { Store } from "../store/index.ts";
import { runCli } from "./commands.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

const NOW = new Date("2026-12-06T12:00:00Z");
const LIMITS_ALPHA = { daily_budget_usd: 2, budget_time_zone: "UTC", run_budget_usd: 1, budget_defaulted: { daily_budget_usd: false, budget_time_zone: true } };

type Fixture = { home: string; store: Store; at: (iso: string) => void; run: (...a: string[]) => Promise<{ code: number; out: string; err: string }> };

/** A sample database built through the real Store, with a clock the test moves. */
function fixture(): Fixture {
  const home = mkdtempSync(join(tmpdir(), "kiln-status-"));
  let now = NOW;
  const store = Store.open(join(home, "kiln.sqlite"), { clock: () => now });
  cleanup.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  return {
    home, store, at: (iso) => { now = new Date(iso); },
    run: async (...a) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(a, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) }, { env: {}, cwd: "/nowhere", clock: () => NOW });
      return { code, out: out.join(""), err: err.join("") };
    },
  };
}

function populate(f: Fixture): void {
  const s = f.store;
  f.at("2026-12-05T10:00:00Z");
  for (const [id, project] of [["T-1", "alpha"], ["T-2", "alpha"], ["T-3", "beta"], ["T-4", "beta"]] as const) s.createTask({ id, project, maxRuns: 5 });
  drive(s, "T-1", TO_RUNNING);
  drive(s, "T-2", [...TO_RUNNING, { event: "blocked", detail: "spent 5 of 5 USD" }]);
  f.at("2026-12-06T01:00:00Z");
  reserve(s, "T-1", "implementer", NOW);
  const done = reserve(s, "T-3", "implementer", NOW);
  drive(s, "T-3", TO_MERGED);
  s.appendEvent({ taskId: "T-3", runId: done.id, type: "run.cost", payload: { usd: 1.5 } });
  s.appendEvent({ taskId: "T-3", type: "run.verified", payload: { sha: "a", passed: true, stage: "test", reason: "", result: null } });
  s.finishRun(done.id, "done");
  f.at("2026-12-06T02:00:00Z");
  s.appendEvent({ taskId: "T-3", type: "task.merged", payload: { mergeSha: "m", prHeadSha: "h", builtOn: [], by: "engine" } });
  s.appendEvent({ taskId: "T-1", type: "run.cost", payload: { usd: 0.25 } });
  f.at("2026-12-05T20:00:00Z");
  s.appendEvent({ taskId: "T-1", type: "run.cost", payload: { usd: 9 } });
}

test("kiln status shows tasks per state, runs in progress, blocked tasks with reason, kill switches and cost today", async () => {
  const f = fixture();
  populate(f);
  pause(f.home, "alpha", new Date("2026-12-06T04:00:00Z"), "tester");
  writeBudgetSnapshot(f.home, "alpha", LIMITS_ALPHA);
  const r = await f.run("status", "--home", f.home);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, [
    "kiln status at 2026-12-06T12:00:00.000Z", "",
    "Tasks per state:", "  BLOCKED: 1", "  INTAKE: 1", "  MERGED: 1", "  RUNNING: 1", "",
    "Runs in progress: 1", "  T-1 implementer since 2026-12-06T01:00:00.000Z", "",
    "Blocked tasks: 1", "  T-2 [alpha]: agent-blocked (class spec) (spent 5 of 5 USD): kiln resume 'T-2' or kiln abandon 'T-2'", "",
    "Active kill switches: 1", "  pause.alpha set by kiln pause at 2026-12-06T04:00:00.000Z", "",
    "Cost today (2026-12-06, UTC): $1.7500", "",
    "Daily budget:",
    "  alpha: ok; spawning is paused by pause.alpha",
    "    daily budget: 1.2500 USD spent or reserved of 2 USD for the day 2026-12-06T00:00:00.000Z to 2026-12-07T00:00:00.000Z, time zone UTC (default)",
    "  beta: limit not known (no run has kept it yet)", "",
    "Engine:", "  alpha: breaker closed", "  beta: breaker closed", "",
  ].join("\n"));
});

test("cost today follows the time zone: the same events are another day in Ho Chi Minh", async () => {
  const f = fixture();
  populate(f);
  // 2026-12-06T12:00Z is 19:00 on 12-06 in Ho Chi Minh: the day starts at 12-05T17:00Z, so the 12-05T20:00Z cost (9 USD) counts too
  const r = await f.run("status", "--home", f.home, "--tz", "Asia/Ho_Chi_Minh");
  assert.match(r.out, /Cost today \(2026-12-06, Asia\/Ho_Chi_Minh\): \$10\.7500/);
});

test("kiln status works while another connection holds an open write transaction, and writes nothing", async () => {
  const f = fixture();
  populate(f);
  const file = join(f.home, "kiln.sqlite");
  const writer = new DatabaseSync(file);
  cleanup.push(() => { try { writer.close(); } catch { /* already closed */ } });
  writer.exec("BEGIN IMMEDIATE");
  writer.prepare("INSERT INTO events (task_id, type, payload, at) VALUES ('T-1', 'run.cost', '{\"usd\":100}', '2026-12-06T05:00:00Z')").run();
  const before = createHash("sha256").update(readFileSync(file)).digest("hex");
  const r = await f.run("status", "--home", f.home);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Cost today \(2026-12-06, UTC\): \$1\.7500/);
  assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), before);
  writer.exec("ROLLBACK");
});

test("the read-only handle cannot write, and does not create a missing database", () => {
  const f = fixture();
  populate(f);
  const db = openReadOnly(join(f.home, "kiln.sqlite"));
  assert.throws(() => db.exec("INSERT INTO events (task_id, type, payload, at) VALUES ('T-1', 'x', '{}', 'now')"), /readonly|read-only|query_only/i);
  assert.throws(() => db.exec("DELETE FROM runs"), /readonly|read-only|query_only/i);
  assert.equal(loadWindow(db, dayWindow("2026-12-05", "UTC")).tasks.length, 4);
  db.close();
  assert.throws(() => openReadOnly(join(f.home, "missing.sqlite")), { code: "NO_DATABASE" });
});

test("a missing database, a foreign file and a newer schema are errors with exit 1", async () => {
  const f = fixture();
  const empty = mkdtempSync(join(tmpdir(), "kiln-status-empty-"));
  cleanup.push(() => rmSync(empty, { recursive: true, force: true }));
  const none = await f.run("status", "--home", empty);
  assert.equal(none.code, 1);
  assert.match(none.err, /no database/);
  assert.ok(!readdirSync(empty).includes("kiln.sqlite"));

  const foreign = mkdtempSync(join(tmpdir(), "kiln-status-foreign-"));
  cleanup.push(() => rmSync(foreign, { recursive: true, force: true }));
  const other = new DatabaseSync(join(foreign, "kiln.sqlite"));
  other.exec("CREATE TABLE x (a)");
  other.close();
  const bad = await f.run("status", "--home", foreign);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /not a kiln database/);

  const newer = mkdtempSync(join(tmpdir(), "kiln-status-newer-"));
  cleanup.push(() => rmSync(newer, { recursive: true, force: true }));
  const n = new DatabaseSync(join(newer, "kiln.sqlite"));
  n.exec("PRAGMA user_version = 999");
  n.close();
  const tooNew = await f.run("status", "--home", newer);
  assert.equal(tooNew.code, 1);
  assert.match(tooNew.err, /newer than this build supports/);
});


test("text from tickets and agents is stripped of terminal control sequences", async () => {
  const f = fixture();
  f.at("2026-12-06T01:00:00Z");
  const evil = "\u001b]0;pwned\u0007\u001b[2J\u001b[31mX\u001b[0m";
  f.store.createTask({ id: `T${evil}`, project: `proj${evil}`, maxRuns: 1 });
  drive(f.store, `T${evil}`, TO_BLOCKED);
  reserve(f.store, `T${evil}`, `role${evil}`, NOW);
  f.store.appendEvent({ taskId: `T${evil}`, type: "task.blocked", payload: { reason: `why${evil}\nFORGED LINE`, detail: `detail${evil}` } });
  mkdirSync(join(f.home, "kill-switch"), { recursive: true });
  writeFileSync(join(f.home, "kill-switch", "breaker"), JSON.stringify({ source: `src${evil}`, at: `t${evil}` }));
  const r = await f.run("status", "--home", f.home);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.match(r.out, /TX \[projX\]: whyX FORGED LINE \(class none\) \(detailX\)/);
  assert.match(r.out, /breaker set by srcX at tX/);
});

test("malformed events are counted and shown, not skipped silently", async () => {
  const f = fixture();
  populate(f);
  f.at("2026-12-06T06:00:00Z");
  f.store.appendEvent({ taskId: "T-1", type: "run.cost", payload: { usd: "lots" } });
  f.store.appendEvent({ taskId: "T-1", type: "run.cost", payload: { usd: 1, pad: "x".repeat(70_000) } });
  const r = await f.run("status", "--home", f.home);
  assert.match(r.out, /Malformed records: 2 \(not used in any number above\)/);
  assert.match(r.out, /event \d+ \(run\.cost\): usd must be a finite number >= 0/);
  assert.match(r.out, /payload is larger than 65536 characters/);
  assert.match(r.out, /Cost today \(2026-12-06, UTC\): \$1\.7500/);
});

test("bad options are usage errors", async () => {
  const f = fixture();
  assert.equal((await f.run("status", "--tz", "Nope/Zone")).code, 2);
  assert.equal((await f.run("status", "extra")).code, 2);
  assert.equal((await f.run("status", "--bogus")).code, 2);
  assert.equal((await f.run("report")).code, 2);
  assert.equal((await f.run("report", "--date", "2026-02-30")).code, 2);
  assert.equal((await f.run("report", "--date", "2026-12-06", "--tz", "Nope/Zone")).code, 2);
});

test("the day window is all that is read: tasks and events of other days stay out of the input", () => {
  const f = fixture();
  populate(f);
  f.at("2026-01-01T00:00:00Z");
  f.store.createTask({ id: "OLD", project: "p", maxRuns: 1 });
  f.store.appendEvent({ taskId: "OLD", type: "run.cost", payload: { usd: 5 } });
  const db = openReadOnly(join(f.home, "kiln.sqlite"));
  const input = loadWindow(db, dayWindow("2026-12-06", "UTC"));
  db.close();
  assert.ok(!input.tasks.some((t) => t.id === "OLD"));
  assert.ok(!input.events.some((e) => e.taskId === "OLD"));
  assert.deepEqual(input.incomplete, []);
  // T-3 merged in the window: its cost event of the same day is there, T-1's cost of the day before is there because T-1 has an event in the window
  assert.ok(input.events.some((e) => e.taskId === "T-3" && e.type === "run.cost"));
});

test("reaching the row limit is said out loud, in the status and in the report, and not as a total", async () => {
  const f = fixture();
  populate(f);
  const db = openReadOnly(join(f.home, "kiln.sqlite"));
  const today = dayWindow("2026-12-06", "UTC");
  const rows = loadStatus(db, today, { maxEvents: 1 });
  const win = loadWindow(db, today, { maxEvents: 1 });
  const full = loadWindow(db, today);
  db.close();
  assert.ok(rows.input.incomplete.some((l) => /more than 1 cost events today/.test(l)), "status rows are marked incomplete");
  assert.ok(win.incomplete.some((l) => /more than 1 events matched/.test(l)));
  assert.deepEqual(full.incomplete, []);
  const text = renderStatus(buildSnapshot(rows, [], NOW, "UTC"), NOW);
  assert.match(text, /^kiln status at [^\n]*\n\nINCOMPLETE: the numbers below are partial, not totals\.\n  - events: more than 1 /);
  const ok = renderStatus(buildSnapshot(loadStatusFull(f.home), [], NOW, "UTC"), NOW);
  assert.doesNotMatch(ok, /INCOMPLETE/);
});

function loadStatusFull(home: string): ReturnType<typeof loadStatus> {
  const db = openReadOnly(join(home, "kiln.sqlite"));
  try {
    return loadStatus(db, dayWindow("2026-12-06", "UTC"));
  } finally {
    db.close();
  }
}

test("more than the listed number of blocked tasks: the total is printed with the list cut", async () => {
  const f = fixture();
  f.at("2026-12-06T01:00:00Z");
  for (let i = 0; i < 53; i++) {
    const id = `B${String(i).padStart(2, "0")}`;
    f.store.createTask({ id, project: "p", maxRuns: 1 });
    drive(f.store, id, TO_BLOCKED);
  }
  const r = await f.run("status", "--home", f.home);
  assert.match(r.out, /Blocked tasks: 53\n/);
  assert.match(r.out, /  B49 \[p\]/);
  assert.doesNotMatch(r.out, /  B50 \[p\]/);
  assert.match(r.out, /\.\.\. and 3 more/);
});

function budgetOf(f: Fixture, over: Partial<typeof LIMITS_ALPHA>, scanLimit?: number, write = true): string {
  if (write) writeBudgetSnapshot(f.home, "alpha", { ...LIMITS_ALPHA, ...over });
  const db = openReadOnly(join(f.home, "kiln.sqlite"));
  try {
    return budgetLines(db, f.home, NOW, scanLimit).join("\n");
  } finally {
    db.close();
  }
}

test("kiln status shows the daily budget through budget/: ok, stopped with the reason, stopped and incomplete", () => {
  const f = fixture();
  populate(f);
  // alpha today: T-1's run has no cost, so it counts at the per-run limit (1.0); plus the 0.25 cost event of T-1 without a run
  const ok = budgetOf(f, {});
  assert.match(ok, /alpha: ok\n    daily budget: 1\.2500 USD spent or reserved of 2 USD for the day 2026-12-06T00:00:00\.000Z to 2026-12-07T00:00:00\.000Z, time zone UTC \(default\)/);
  assert.match(ok, /beta: limit not known/);
  assert.match(budgetOf(f, { daily_budget_usd: 1.25 }), /alpha: stopped: the daily budget is used up/);
  assert.match(budgetOf(f, { daily_budget_usd: 1.25 }), /of 1\.25 USD/);
  f.at("2026-12-06T07:00:00Z");
  f.store.appendEvent({ taskId: "T-1", type: "run.cost", payload: { usd: 0.5 } });
  const cut = budgetOf(f, {}, 1);
  assert.match(cut, /alpha: stopped, incomplete: too many runs to add up/);
  assert.doesNotMatch(cut, /alpha: ok/);
  assert.match(cut, /spent or reserved of 2 USD/);
  assert.match(cut, /\d\.\d{4}\+ USD/);
});

test("a kept limit file that cannot be used is said to be unreadable, never ok and never 'no run has kept it'", async () => {
  const f = fixture();
  populate(f);
  const dir = join(f.home, "projects", "alpha");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "budget.json");
  for (const content of ["{not json \u001b[31msecret-looking", JSON.stringify({ daily_budget_usd: -1 }), "x".repeat(5000)]) {
    writeFileSync(file, content);
    const out = budgetOf(f, {}, undefined, false);
    assert.match(out, /alpha: limit not readable: the file is not valid limits/);
    assert.doesNotMatch(out, /alpha: (ok|stopped|limit not known)/);
    assert.doesNotMatch(out, /secret-looking|\u001b|xxxx/);
  }
  assert.match(budgetOf(f, {}, undefined, false), /beta: limit not known \(no run has kept it yet\)/);
  rmSync(file);
  assert.match(budgetOf(f, {}, undefined, false), /alpha: limit not known \(no run has kept it yet\)/);
});

test("a limit file that cannot be reached (a stat error that is not ENOENT) is 'not readable: EACCES', not 'no run has kept it'", { skip: process.getuid?.() === 0 ? "root can read any directory" : false }, () => {
  const f = fixture();
  populate(f);
  const dir = join(f.home, "projects", "alpha");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "budget.json"), JSON.stringify(LIMITS_ALPHA));
  chmodSync(dir, 0o000);
  try {
    const out = budgetOf(f, {}, undefined, false);
    assert.match(out, /alpha: limit not readable: EACCES/);
    assert.doesNotMatch(out, /alpha: (ok|stopped|limit not known)/);
  } finally {
    chmodSync(dir, 0o700);
  }
});
