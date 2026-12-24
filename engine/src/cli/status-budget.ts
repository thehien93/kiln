import type { DatabaseSync } from "node:sqlite";
import { MIN_RESERVE_USD, dailyBudgetReport, formatDailyBudget, readBudgetSnapshot } from "../budget/index.ts";
import type { DailyBudgetReport } from "../budget/index.ts";
import { cleanText } from "../metrics/index.ts";
import { activeSwitch } from "../run/switches.ts";
import { spendWithin } from "../store/spend.ts";

const MAX_PROJECTS = 20;

/** ok, or stopped with the reason. A spend that could not be added up completely is never "ok". The test is the gate's: less than MIN_RESERVE_USD left. */
export function budgetState(r: DailyBudgetReport): string {
  if (r.truncated) return "stopped, incomplete: too many runs to add up, so the spent amount is a lower bound";
  if (r.limitUsd - r.spentUsd < MIN_RESERVE_USD) return "stopped: the daily budget is used up";
  return "ok";
}

/**
 * The daily budget of each project that has tasks, from `budget/`: the same day, the same sum and the same text as
 * `kiln pause` shows, through a read-only handle. The limits are the ones the project's last run kept (a hint, as for
 * `kiln pause`); a project that has never run has none and is said so.
 */
export function budgetLines(db: DatabaseSync, home: string, now: Date, scanLimit?: number): string[] {
  const projects = (db.prepare(`SELECT DISTINCT project FROM tasks ORDER BY project LIMIT ${MAX_PROJECTS + 1}`).all() as { project: string }[]).map((r) => r.project);
  const out = ["", "Daily budget:"];
  if (projects.length === 0) return [...out, "  (no projects)"];
  for (const project of projects.slice(0, MAX_PROJECTS)) {
    const name = cleanText(project, 60);
    let limits;
    try {
      limits = readBudgetSnapshot(home, project);
    } catch {
      limits = undefined;
    }
    if (limits === undefined) {
      out.push(`  ${name}: limit not known (no run has kept it yet)`);
      continue;
    }
    const report = dailyBudgetReport({ spendWithin: (scope) => spendWithin(db, scope) }, limits, project, now, scanLimit);
    const paused = activeSwitch(home, project);
    out.push(`  ${name}: ${budgetState(report)}${paused === undefined ? "" : `; spawning is paused by ${cleanText(paused.name, 60)}`}`, `    ${formatDailyBudget(report)}`);
  }
  if (projects.length > MAX_PROJECTS) out.push(`  ... and more projects than the ${MAX_PROJECTS} listed`);
  return out;
}
