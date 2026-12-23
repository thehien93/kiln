import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreError } from "../store/index.ts";
import { decideSpawn, maySpawn, reservedUsdOf, reserveWithBudget } from "./gate.ts";
import { costedRun, limits, NOW, openStore } from "./kit.ts";
import { COST_EVENT, RESERVED_EVENT, runUsd } from "./spend.ts";

const none = () => undefined;
const ask = (store: ReturnType<typeof openStore>["store"], l: ReturnType<typeof limits>, taskId: string, project = "p", now = NOW) =>
  reserveWithBudget({ store, limits: l, project, taskId, role: "implement", now, activeSwitch: none });

test("the grant is the per-run limit, cut to what the task and the day have left", () => {
  const l = limits({ run_budget_usd: 3, task_budget_usd: 10, daily_budget_usd: 20 });
  assert.deepEqual(decideSpawn(l, 0, 0, undefined), { allowed: true, reservedUsd: 3, taskLeftUsd: 10, dayLeftUsd: 20 });
  assert.equal(decideSpawn(l, 8.5, 0, undefined).allowed && (decideSpawn(l, 8.5, 0, undefined) as { reservedUsd: number }).reservedUsd, 1.5);
  assert.equal((decideSpawn(l, 0, 19, undefined) as { reservedUsd: number }).reservedUsd, 1);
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
  assert.match(r.allowed ? "" : r.detail, /5\.0000 of 5 USD .*UTC/);
  assert.equal(ask(store, l, "q#1", "q").allowed, true, "another project has its own day");
  const tomorrow = new Date("2026-12-25T00:00:00Z");
  assert.equal(ask(store, l, "p#2", "p", tomorrow).allowed, true, "the next day starts at zero");
});

test("the day is cut at midnight of the project's zone, not UTC", () => {
  const { store } = openStore(() => new Date("2026-12-24T16:30:00Z"));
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

test("runUsd: a cost event that is not a valid amount does not hide the reservation; a run with no record counts the fallback", () => {
  const ev = (type: string, payload: unknown) => ({ type, payload });
  const run = (events: { type: string; payload: unknown }[]) => ({ runId: 1, taskId: "t", reservedAt: "x", events });
  for (const bad of [{ usd: "0" }, { usd: -1 }, { usd: null }, { usd: Number.NaN }, null, "free", {}]) {
    assert.equal(runUsd(run([ev(RESERVED_EVENT, { usd: 2 }), ev(COST_EVENT, bad)]), 9), 2, JSON.stringify(bad));
  }
  assert.equal(runUsd(run([]), 9), 9);
  assert.equal(runUsd(run([ev(COST_EVENT, { usd: 1 }), ev(COST_EVENT, { usd: 0.25 })]), 9), 1.25);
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
  assert.equal(reservedUsdOf(store, "p#1", a.run.id), 3);
  assert.equal(reservedUsdOf(store, "p#1", b.run.id), 1);
  assert.equal(reservedUsdOf(store, "p#1", 999), undefined);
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
