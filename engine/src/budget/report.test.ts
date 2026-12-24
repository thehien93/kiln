import assert from "node:assert/strict";
import { test } from "node:test";
import { costedRun, limits, NOW, openStore } from "./kit.ts";
import { dailyBudgetReport, formatDailyBudget } from "./report.ts";

test("dailyBudgetReport returns the values `kiln status` shows: spent, limit, zone, defaults, window", () => {
  const { store } = openStore();
  store.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  costedRun(store, "p#1", 1.5);
  const set = dailyBudgetReport(store, limits({ daily_budget_usd: 20, budget_time_zone: "Asia/Ho_Chi_Minh" }), "p", NOW);
  assert.deepEqual(set, {
    spentUsd: 1.5, limitUsd: 20, zone: "Asia/Ho_Chi_Minh", limitIsDefault: false, zoneIsDefault: false,
    windowStartIso: "2026-12-23T17:00:00.000Z", windowEndIso: "2026-12-24T17:00:00.000Z", truncated: false,
  });
  const def = dailyBudgetReport(store, limits({}), "p", NOW);
  assert.deepEqual([def.limitUsd, def.limitIsDefault, def.zone, def.zoneIsDefault], [100, true, "UTC", true]);
  assert.equal(dailyBudgetReport(store, limits({}), "other", NOW).spentUsd, 0, "another project's money is not counted");
});

test("formatDailyBudget says what is a default, and marks a sum that stopped at the scan limit", () => {
  const { store } = openStore();
  store.createTask({ id: "p#1", project: "p", maxRuns: 9 });
  for (let i = 0; i < 3; i++) costedRun(store, "p#1", 1);
  const text = formatDailyBudget(dailyBudgetReport(store, limits({ daily_budget_usd: 20 }), "p", NOW, 2));
  assert.match(text, /^daily budget: \d\.\d{4}\+ USD spent or reserved of 20 USD for the day .* time zone UTC \(default\)$/);
  assert.doesNotMatch(text, /20 USD \(default/);
});
