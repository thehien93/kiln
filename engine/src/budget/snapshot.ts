import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isTimeZone } from "../contract/limits.ts";
import type { BudgetLimits } from "./report.ts";

/**
 * The budget limits a run used, kept in `$KILN_HOME/projects/<id>/budget.json`, so that `kiln pause` and `kiln resume`,
 * which have no project file, can show the limit in force. Written when a run starts. A hint for people, never an input
 * of the budget gate: the gate always reads the project file at base.
 */
const FILE = "budget.json";
const MAX_BYTES = 4096;

export function writeBudgetSnapshot(home: string, project: string, l: BudgetLimits): void {
  const dir = join(home, "projects", project);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${FILE}.${randomUUID()}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ daily_budget_usd: l.daily_budget_usd, budget_time_zone: l.budget_time_zone, run_budget_usd: l.run_budget_usd, budget_defaulted: l.budget_defaulted })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, join(dir, FILE));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1e9;

/** The snapshot, or undefined when there is none or it is not what this code wrote (a file that fails any check is ignored, not trusted). */
export function readBudgetSnapshot(home: string, project: string): BudgetLimits | undefined {
  const file = join(home, "projects", project, FILE);
  try {
    if (statSync(file).size > MAX_BYTES) return undefined;
    const j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const d = j["budget_defaulted"] as Record<string, unknown> | null;
    if (!isNum(j["daily_budget_usd"]) || !isNum(j["run_budget_usd"]) || typeof j["budget_time_zone"] !== "string" || !isTimeZone(j["budget_time_zone"])) return undefined;
    if (typeof d?.["daily_budget_usd"] !== "boolean" || typeof d["budget_time_zone"] !== "boolean") return undefined;
    return { daily_budget_usd: j["daily_budget_usd"], run_budget_usd: j["run_budget_usd"], budget_time_zone: j["budget_time_zone"], budget_defaulted: { daily_budget_usd: d["daily_budget_usd"], budget_time_zone: d["budget_time_zone"] } };
  } catch {
    return undefined;
  }
}
