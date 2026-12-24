import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { dailyBudgetReport, formatDailyBudget, readBudgetSnapshot } from "../budget/index.ts";
import type { BudgetLimits } from "../budget/index.ts";
import { loadProject, resolveLimits } from "../contract/index.ts";
import { projectExists } from "../run/switches.ts";
import { Store } from "../store/index.ts";

const PROJECT_FILE = ".kiln/project.yaml";
const MAX_PROJECT_BYTES = 256 * 1024;

/** The limits of the project file in `dir`, when it names this project. A file that does not load is not a source. */
function fileLimits(dir: string, project: string): BudgetLimits | undefined {
  const file = join(dir, PROJECT_FILE);
  try {
    if (!statSync(file).isFile() || statSync(file).size > MAX_PROJECT_BYTES) return undefined;
    const p = loadProject(readFileSync(file, "utf8"));
    return p.id === project ? resolveLimits(p) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What "known" means for `kiln pause --project X`: this home has a directory for X (a run started there), or the current
 * directory holds a `.kiln/project.yaml` that loads and has `id: X`. Anything else is an error, so a typo cannot pause nothing.
 */
export function projectKnown(home: string, project: string, cwd: string): boolean {
  return projectExists(home, project) || fileLimits(cwd, project) !== undefined;
}

/** The daily budget line for `kiln pause` and `kiln resume`: spent, limit, zone and whether they are defaults. Never throws. */
export function budgetLine(home: string, project: string, cwd: string, now: Date): string {
  const fromFile = fileLimits(cwd, project);
  const limits = fromFile ?? readBudgetSnapshot(home, project);
  if (limits === undefined) return "daily budget: not shown (run this from the project directory, or after the project has run once)";
  const db = join(home, "kiln.sqlite");
  const source = fromFile === undefined ? "as of the last run" : "from .kiln/project.yaml here";
  if (!existsSync(db)) return `${formatDailyBudget({ ...dailyReportEmpty(limits, now) })} (${source})`;
  let store: Store | undefined;
  try {
    store = Store.open(db, { clock: () => now });
    return `${formatDailyBudget(dailyBudgetReport(store, { ...limits }, project, now))} (${source})`;
  } catch (e) {
    return `daily budget: spent not available (${e instanceof Error ? e.message : String(e)})`;
  } finally {
    store?.close();
  }
}

function dailyReportEmpty(limits: BudgetLimits, now: Date): ReturnType<typeof dailyBudgetReport> {
  return dailyBudgetReport({ spendWithin: () => ({ usd: 0, runs: 0, truncated: false }) }, limits, "", now);
}
