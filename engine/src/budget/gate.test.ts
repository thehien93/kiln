import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreError } from "../store/index.ts";
import { decideSpawn, maySpawn, reserveWithBudget } from "./gate.ts";
import { costedRun, limits, NOW, openStore, rawEvent } from "./kit.ts";
import { COST_EVENT, RESERVED_EVENT } from "./spend.ts";

const none = () => undefined;
const ask = (store: ReturnType<typeof openStore>["store"], l: ReturnType<typeof limits>, taskId: string, project = "p", now = NOW, scanLimit?: number) =>
  reserveWithBudget({ store, limits: l, project, taskId, role: "implement", now, activeSwitch: none, ...(scanLimit === undefined ? {} : { scanLimit }) });
const tot = (usd: number, truncated = false) => ({ usd, runs: 0, truncated });
const dayOf = (usd: number) => ({ ...tot(usd), startIso: "a", endIso: "b" });

test("the grant is the per-run limit, cut to what the task and the day have left", () => {
  const l = limits({ run_budget_usd: 3, task_budget_usd: 10, daily_budget_usd: 20 });
  assert.deepEqual(decideSpawn(l, tot(0), dayOf(0), undefined), { allowed: true, reservedUsd: 3, taskLeftUsd: 10, dayLeftUsd: 20 });
  assert.deepEqual(decideSpawn(l, tot(8.5), dayOf(0), undefined), { allowed: true, reservedUsd: 1.5, taskLeftUsd: 1.5, dayLeftUsd: 20 });
  assert.deepEqual(decideSpawn(l, tot(0), dayOf(19), undefined), { allowed: true, reservedUsd: 1, taskLeftUsd: 10, dayLeftUsd: 1 });
});

test("AC1: a task that reached its budget gets no spawn, for every role", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 4, daily_budget_usd: 100 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  costedRun(store, "p#1", 4);
  for (const role of ["plan", "implement", "evaluate", "rebase", "oops"]) {
    const r = reserveWithBudget({ store, limits: l, project: "p", taskId: "p#1", role, now: NOW, activeSwitch: none });
    assert.equal(r.allowed, false, role);
    assert.equal(r.allowed ? "" : r.reason, "task_budget");
  }
  assert.equal(store.listRuns("p#1").length, 1, "no run was reserved by a refused spawn");
});

test("AC1: a project that spent its day gets no spawn, a new day or another project does", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  store.createTask({ id: "p#2", project: "p", maxRuns: 20 });
  store.createTask({ id: "q#1", project: "q", maxRuns: 20 });
  costedRun(store, "p#1", 3);
  costedRun(store, "p#1", 2);
  const r = ask(store, l, "p#2");
  assert.equal(r.allowed ? "" : r.reason, "daily_budget");
  assert.match(r.allowed ? "" : r.detail, /^daily budget: 5\.0000 USD spent or reserved of 5 USD for the day 2026-12-24T00:00:00\.000Z to 2026-12-25T00:00:00\.000Z, time zone UTC \(default\)$/);
  assert.equal(ask(store, l, "q#1", "q").allowed, true, "another project has its own day");
  const tomorrow = new Date("2026-12-25T00:00:00Z");
  assert.equal(ask(store, l, "p#2", "p", tomorrow).allowed, true, "the next day starts at zero");
});

test("the day is cut at midnight of the project's zone, not UTC", () => {
  const { store } = openStore(new Date("2026-12-24T16:30:00Z"));
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5, budget_time_zone: "Asia/Ho_Chi_Minh" });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  costedRun(store, "p#1", 5); // reserved 16:30Z = 23:30 on the 24th in Ho Chi Minh
  const sameDay = new Date("2026-12-24T16:59:00Z");
  const nextDay = new Date("2026-12-24T17:00:00Z");
  assert.equal(ask(store, l, "p#1", "p", sameDay).allowed, false);
  assert.equal(ask(store, l, "p#1", "p", nextDay).allowed, true);
  const utc = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  assert.equal(ask(store, utc, "p#1", "p", nextDay).allowed, false, "in UTC it is still the same day");
});

test("a run in progress counts its reserved maximum", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const a = ask(store, l, "p#1");
  const b = ask(store, l, "p#1");
  const c = ask(store, l, "p#1");
  assert.deepEqual([a, b, c].map((r) => r.allowed && r.decision.reservedUsd), [3, 2, false]);
  assert.equal(store.listRuns("p#1").length, 2);
});

test("a run that ended without a cost event counts its reserved maximum, never 0", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  for (const _ of [1, 2]) {
    const r = ask(store, l, "p#1");
    assert.ok(r.allowed);
    store.finishRun(r.run.id, "error-infra"); // crashed: no run.cost
  }
  assert.equal(ask(store, l, "p#1").allowed, false);
});

test("a run that reported a cost counts the cost, not the reservation", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const r = ask(store, l, "p#1");
  assert.ok(r.allowed);
  store.appendEvent({ taskId: "p#1", runId: r.run.id, type: COST_EVENT, payload: { usd: 0.5 } });
  const next = ask(store, l, "p#1");
  assert.ok(next.allowed);
  assert.equal(next.decision.dayLeftUsd, 4.5);
});

test("a cost event that is not a valid amount does not hide the reservation (valid, invalid, damaged JSON)", () => {
  const bads = [{ usd: "0" }, { usd: -1 }, { usd: null }, { usd: 1e12 }, null, "free", {}];
  for (const [i, bad] of bads.entries()) {
    const { store } = openStore();
    const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
    store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
    const r = ask(store, l, "p#1");
    assert.ok(r.allowed);
    store.appendEvent({ taskId: "p#1", runId: r.run.id, type: COST_EVENT, payload: bad });
    const next = ask(store, l, "p#1");
    assert.ok(next.allowed, `case ${i}`);
    assert.equal(next.decision.dayLeftUsd, 2, `case ${i}: the bad cost left the run at its reserved 3`);
  }
});

test("a cost event that is not JSON at all does not hide the reservation either", () => {
  const { store, path } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const r = ask(store, l, "p#1");
  assert.ok(r.allowed);
  rawEvent(path, "p#1", r.run.id, COST_EVENT, "{not json");
  const next = ask(store, l, "p#1");
  assert.ok(next.allowed);
  assert.equal(next.decision.dayLeftUsd, 2);
});

test("several valid cost events of one run add up", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const r = ask(store, l, "p#1");
  assert.ok(r.allowed);
  for (const usd of [1, 0.25]) store.appendEvent({ taskId: "p#1", runId: r.run.id, type: COST_EVENT, payload: { usd } });
  const next = ask(store, l, "p#1");
  assert.ok(next.allowed);
  assert.equal(next.decision.dayLeftUsd, 3.75);
});

test("a cost event with no run (run_id null) still counts for its task and day", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  store.appendEvent({ taskId: "p#1", type: COST_EVENT, payload: { usd: 4.5 } });
  const r = ask(store, l, "p#1");
  assert.ok(r.allowed);
  assert.equal(r.decision.reservedUsd, 0.5);
});

test("a run with no reservation record (older database) counts the per-run limit", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  store.reserveRun("p#1", "implement"); // no run.reserved event
  const r = ask(store, l, "p#1");
  assert.ok(r.allowed);
  assert.equal(r.decision.reservedUsd, 2);
});

test("the reserved amount is recorded with the run and read back for the agent budget", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 3, task_budget_usd: 4, daily_budget_usd: 100 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const a = ask(store, l, "p#1");
  const b = ask(store, l, "p#1");
  assert.ok(a.allowed && b.allowed);
  assert.equal(store.reservedUsd(a.run.id), 3);
  assert.equal(store.reservedUsd(b.run.id), 1);
  assert.equal(store.reservedUsd(999), undefined);
});

test("a kill switch refuses first and reserves nothing", () => {
  const { store } = openStore();
  const l = limits({});
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const sw = { name: "pause.p", source: "kiln pause", at: "t", by: "ann" };
  const r = reserveWithBudget({ store, limits: l, project: "p", taskId: "p#1", role: "plan", now: NOW, activeSwitch: () => sw });
  assert.equal(r.allowed ? "" : r.reason, "kill_switch");
  assert.equal(store.listRuns("p#1").length, 0);
  assert.equal(maySpawn({ store, limits: l, project: "p", taskId: "p#1", now: NOW, activeSwitch: () => sw }).allowed, false);
});

test("max_runs still refuses, and the refused reservation leaves no event behind", () => {
  const { store } = openStore();
  const l = limits({});
  store.createTask({ id: "p#1", project: "p", maxRuns: 1 });
  assert.ok(ask(store, l, "p#1").allowed);
  assert.throws(() => ask(store, l, "p#1"), (e) => e instanceof StoreError && e.code === "MAX_RUNS_EXCEEDED");
  assert.equal(store.listEvents("p#1").filter((e) => e.type === RESERVED_EVENT).length, 1);
});

test("the default daily budget is a number, never no limit", () => {
  assert.equal(limits({}).daily_budget_usd, 100);
  assert.equal(limits({}).budget_time_zone, "UTC");
});

test("a run counts in full in every day it overlaps; in progress, at its reserved maximum, also the next day", () => {
  const { store, at } = openStore(new Date("2026-12-24T23:59:00Z"));
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const inFlight = ask(store, l, "p#1", "p", new Date("2026-12-24T23:59:00Z"));
  assert.ok(inFlight.allowed);
  const after = ask(store, l, "p#1", "p", new Date("2026-12-25T00:01:00Z"));
  assert.ok(after.allowed);
  assert.equal(after.decision.dayLeftUsd, 2, "the run reserved at 23:59 and still open counts on the 25th");
  at("2026-12-25T00:02:00Z");
  store.appendEvent({ taskId: "p#1", runId: inFlight.run.id, type: COST_EVENT, payload: { usd: 1 } });
  store.finishRun(inFlight.run.id, "done");
  store.finishRun(after.run.id, "done");
  const later = ask(store, l, "p#1", "p", new Date("2026-12-25T00:03:00Z"));
  assert.ok(later.allowed);
  assert.equal(later.decision.dayLeftUsd, 2, "run 1 cost 1 and run 2 (no cost) reserved 2: both overlap the 25th");
  const stillOpen = maySpawn({ store, limits: l, project: "p", taskId: "p#1", now: new Date("2026-12-26T00:00:00Z"), activeSwitch: none });
  assert.ok(stillOpen.allowed);
  assert.equal(stillOpen.dayLeftUsd, 3, "the run reserved at 00:03 on the 25th never ended: its 2 USD is still counted on the 26th");
  at("2026-12-25T00:04:00Z");
  store.finishRun(later.run.id, "done");
  const nextDay = maySpawn({ store, limits: l, project: "p", taskId: "p#1", now: new Date("2026-12-26T00:00:00Z"), activeSwitch: none });
  assert.ok(nextDay.allowed);
  assert.equal(nextDay.dayLeftUsd, 5, "all three ended before the 26th began");
});

test("a run that ended before the day began, and one reserved after it ended, do not count", () => {
  const { store, at } = openStore(new Date("2026-12-23T22:00:00Z"));
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  costedRun(store, "p#1", 3);
  at("2026-12-25T01:00:00Z");
  costedRun(store, "p#1", 3);
  const r = ask(store, l, "p#1", "p", new Date("2026-12-24T12:00:00Z"));
  assert.ok(r.allowed);
  assert.equal(r.decision.dayLeftUsd, 5);
});

test("the day budget on a DST day (23 hours) counts a run from 23:30 local through the 00:30 after it", () => {
  const zone = "America/New_York";
  const { store } = openStore(new Date("2026-03-09T03:30:00Z")); // 23:30 on the 8th in New York (EDT, UTC-4: the clocks moved at 02:00)
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5, budget_time_zone: zone });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const inFlight = ask(store, l, "p#1", "p", new Date("2026-03-09T03:30:00Z"));
  assert.ok(inFlight.allowed);
  const after = ask(store, l, "p#1", "p", new Date("2026-03-09T04:30:00Z")); // 00:30 on the 9th
  assert.ok(after.allowed);
  assert.equal(after.decision.dayLeftUsd, 2);
});

test("too many runs to add up: the answer is stop with its own reason, exactly at the limit still counts", () => {
  const l = limits({ run_budget_usd: 1, task_budget_usd: 1000, daily_budget_usd: 1000 });
  for (const [scan, extra, expectReason] of [[3, 0, undefined], [3, 1, "spend_scan_limit"]] as const) {
    const { store } = openStore();
    store.createTask({ id: "p#1", project: "p", maxRuns: 50 });
    for (let i = 0; i < 3 + extra; i++) costedRun(store, "p#1", 0.5);
    const r = ask(store, l, "p#1", "p", NOW, scan);
    assert.equal(r.allowed ? undefined : r.reason, expectReason, `${3 + extra} runs, limit ${scan}`);
  }
});

test("the scan limit applies to the day as well as to the task, and to stray cost events", () => {
  const l = limits({ run_budget_usd: 1, task_budget_usd: 1000, daily_budget_usd: 1000 });
  const a = openStore();
  a.store.createTask({ id: "p#1", project: "p", maxRuns: 50 });
  a.store.createTask({ id: "p#2", project: "p", maxRuns: 50 });
  for (const t of ["p#1", "p#1", "p#2", "p#2"]) costedRun(a.store, t, 0.5);
  const day = ask(a.store, l, "p#1", "p", NOW, 3);
  assert.equal(day.allowed ? undefined : day.reason, "spend_scan_limit", "2 + 2 runs of the day, limit 3; each task alone has only 2");
  const b = openStore();
  b.store.createTask({ id: "p#1", project: "p", maxRuns: 50 });
  for (let i = 0; i < 4; i++) b.store.appendEvent({ taskId: "p#1", type: COST_EVENT, payload: { usd: 0.1 } });
  const stray = ask(b.store, l, "p#1", "p", NOW, 3);
  assert.equal(stray.allowed ? undefined : stray.reason, "spend_scan_limit");
  const atLimit = ask(b.store, l, "p#1", "p", NOW, 4);
  assert.equal(atLimit.allowed, true);
});

test("a scan-limit stop reserves nothing and says what it could not add up", () => {
  const { store } = openStore();
  const l = limits({ run_budget_usd: 1, task_budget_usd: 1000, daily_budget_usd: 1000 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 50 });
  for (let i = 0; i < 3; i++) costedRun(store, "p#1", 0.5);
  const r = ask(store, l, "p#1", "p", NOW, 2);
  assert.ok(!r.allowed);
  assert.match(r.detail, /more than the limit of runs to add up for the task/);
  assert.equal(store.listRuns("p#1").length, 3);
});

test("a run that never ended counts in every later day, and the stop message names it and says what closes it", () => {
  const { store, at } = openStore(new Date("2026-12-22T09:00:00Z"));
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 3 });
  store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const crashed = ask(store, l, "p#1", "p", new Date("2026-12-22T09:00:00Z"));
  assert.ok(crashed.allowed); // the engine died: no cost, no end
  at("2026-12-24T10:00:00Z");
  const stop = ask(store, l, "p#1");
  assert.ok(!stop.allowed);
  assert.equal(stop.reason, "daily_budget");
  assert.match(stop.detail, new RegExp(`1 run\\(s\\) from an earlier day never ended \\(run ${crashed.run.id}\\): each counts at its reserved maximum until recovery closes it, which happens when the engine next starts`));
  store.finishRun(crashed.run.id, "recovered"); // what recoverCrashedRuns does
  const same = ask(store, l, "p#1");
  assert.ok(!same.allowed && !same.detail.includes("never ended"), "closed today: it overlaps today, still counted, but the note is gone");
  assert.equal(ask(store, l, "p#1", "p", new Date("2026-12-25T00:00:00Z")).allowed, true, "the next day it no longer overlaps");
});

test("day bounds: a run that ended exactly at the start of the day counts (safe side); one reserved exactly at the end of the day does not", () => {
  const l = limits({ run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  const left = (store: ReturnType<typeof openStore>["store"]): number => {
    const d = maySpawn({ store, limits: l, project: "p", taskId: "p#1", now: new Date("2026-12-24T12:00:00Z"), activeSwitch: none });
    assert.ok(d.allowed);
    return d.dayLeftUsd;
  };
  const endsAtStart = openStore(new Date("2026-12-23T22:00:00Z"));
  endsAtStart.store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const a = endsAtStart.store.reserveRun("p#1", "implement"); // no cost: counts at the 3 USD it may spend
  endsAtStart.at("2026-12-24T00:00:00.000Z");
  endsAtStart.store.finishRun(a.id, "done");
  assert.equal(left(endsAtStart.store), 2, "ended at 00:00:00.000 exactly: it overlaps the day");

  const endsBefore = openStore(new Date("2026-12-23T22:00:00Z"));
  endsBefore.store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  const b = endsBefore.store.reserveRun("p#1", "implement");
  endsBefore.at("2026-12-23T23:59:59.999Z");
  endsBefore.store.finishRun(b.id, "done");
  assert.equal(left(endsBefore.store), 5, "ended one millisecond before the day: it does not");

  const startsAtEnd = openStore(new Date("2026-12-25T00:00:00.000Z"));
  startsAtEnd.store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  startsAtEnd.store.reserveRun("p#1", "implement");
  assert.equal(left(startsAtEnd.store), 5, "reserved at 00:00:00.000 of the next day: not this day");

  const startsBefore = openStore(new Date("2026-12-24T23:59:59.999Z"));
  startsBefore.store.createTask({ id: "p#1", project: "p", maxRuns: 20 });
  startsBefore.store.reserveRun("p#1", "implement");
  assert.equal(left(startsBefore.store), 2, "reserved one millisecond before the day ends: it counts");
});
