import type { ResolvedLimits } from "../contract/index.ts";

/** The part of the limits a budget report needs: also what `snapshot.ts` keeps. */
export type BudgetLimits = Pick<ResolvedLimits, "daily_budget_usd" | "budget_time_zone" | "run_budget_usd" | "budget_defaulted">;
import type { SpendTotal, Store } from "../store/index.ts";
import { MAX_SPEND_RUNS } from "./spend.ts";
import { dayWindow } from "./window.ts";

/** The daily budget in force for a project, for people to read (`kiln pause`, `kiln resume`, `kiln status`, a stop message). */
export type DailyBudgetReport = {
  spentUsd: number;
  limitUsd: number;
  zone: string;
  /** The project file did not set the limit: 100 USD is Kiln's default, not the owner's choice. */
  limitIsDefault: boolean;
  zoneIsDefault: boolean;
  windowStartIso: string;
  windowEndIso: string;
  /** Too many runs to add up: `spentUsd` is a lower bound and spawning is stopped. */
  truncated: boolean;
};

export function dailyBudgetReport(store: Pick<Store, "spendWithin">, limits: BudgetLimits, project: string, now: Date, scanLimit = MAX_SPEND_RUNS): DailyBudgetReport {
  const day = dayWindow(now, limits.budget_time_zone);
  const spent = store.spendWithin({ project, startIso: day.startIso, endIso: day.endIso, fallbackUsd: limits.run_budget_usd, limit: scanLimit });
  return reportOf(limits, spent, day);
}

export function reportOf(limits: BudgetLimits, spent: SpendTotal, day: { startIso: string; endIso: string }): DailyBudgetReport {
  return {
    spentUsd: spent.usd, limitUsd: limits.daily_budget_usd, zone: limits.budget_time_zone, limitIsDefault: limits.budget_defaulted.daily_budget_usd,
    zoneIsDefault: limits.budget_defaulted.budget_time_zone, windowStartIso: day.startIso, windowEndIso: day.endIso, truncated: spent.truncated,
  };
}

/** One line: spent (and reserved) so far today, the limit, the zone, and whether each is the default. */
export function formatDailyBudget(r: DailyBudgetReport): string {
  const limit = `${r.limitUsd} USD${r.limitIsDefault ? " (default: the project file sets none)" : ""}`;
  const zone = `${r.zone}${r.zoneIsDefault ? " (default)" : ""}`;
  return `daily budget: ${r.spentUsd.toFixed(4)}${r.truncated ? "+" : ""} USD spent or reserved of ${limit} for the day ${r.windowStartIso} to ${r.windowEndIso}, time zone ${zone}`;
}
