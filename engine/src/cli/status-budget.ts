import { statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MIN_RESERVE_USD, dailyBudgetReport, formatDailyBudget, readBudgetSnapshot } from "../budget/index.ts";
import type { BudgetLimits, DailyBudgetReport } from "../budget/index.ts";
import { cleanText } from "../metrics/index.ts";
import { activeSwitch } from "../run/switches.ts";
import { spendWithin } from "../store/spend.ts";

const MAX_PROJECTS = 20;

type Kept = { kind: "limits"; limits: BudgetLimits } | { kind: "none" } | { kind: "unreadable"; why: string };

/**
 * The limits the project's last run kept. No file is "none". A file that cannot be read, is too big or does not hold valid
 * limits is "unreadable" with a short reason that never quotes the file: `readBudgetSnapshot` answers undefined for all of
 * these, so the file is looked at first to tell them apart.
 */
function keptLimits(home: string, project: string): Kept {
  try {
    statSync(join(home, "projects", project, "budget.json"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "none" } : { kind: "unreadable", why: cleanText(code ?? (e instanceof Error ? e.name : "error"), 40) };
  }
  try {
    const limits = readBudgetSnapshot(home, project);
    return limits === undefined ? { kind: "unreadable", why: "the file is not valid limits (too big, not JSON, or a field is wrong)" } : { kind: "limits", limits };
  } catch (e) {
    return { kind: "unreadable", why: cleanText(e instanceof Error ? e.name : "error", 40) };
  }
}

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
    const kept = keptLimits(home, project);
    if (kept.kind !== "limits") {
      out.push(`  ${name}: ${kept.kind === "none" ? "limit not known (no run has kept it yet)" : `limit not readable: ${kept.why}`}`);
      continue;
    }
    const limits = kept.limits;
    const report = dailyBudgetReport({ spendWithin: (scope) => spendWithin(db, scope) }, limits, project, now, scanLimit);
    const paused = activeSwitch(home, project);
    out.push(`  ${name}: ${budgetState(report)}${paused === undefined ? "" : `; spawning is paused by ${cleanText(paused.name, 60)}`}`, `    ${formatDailyBudget(report)}`);
  }
  if (projects.length > MAX_PROJECTS) out.push(`  ... and more projects than the ${MAX_PROJECTS} listed`);
  return out;
}
