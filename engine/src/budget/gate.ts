import type { ResolvedLimits } from "../contract/index.ts";
import type { SwitchInfo } from "../run/switches.ts";
import type { Run, SpendTotal, Store } from "../store/index.ts";
import { formatDailyBudget, reportOf } from "./report.ts";
import { MAX_SPEND_RUNS, RESERVED_EVENT } from "./spend.ts";
import { dayWindow } from "./window.ts";

/** Less than this is not a budget a run can start with (the CLI is given the amount with 4 decimals). */
export const MIN_RESERVE_USD = 0.0001;

export type SpawnDenial = {
  allowed: false;
  /**
   * `kill_switch`: a pause flag. `task_budget`: the task is out of money (spec 4.2: BLOCKED). `daily_budget`: the project is
   * out for today (the caller pauses, it does not block the task). `spend_scan_limit`: too many runs to add up, so nothing
   * can be said to be affordable (the caller pauses; a person must look).
   */
  reason: "kill_switch" | "task_budget" | "daily_budget" | "spend_scan_limit";
  detail: string;
};
export type SpawnGrant = { allowed: true; reservedUsd: number; taskLeftUsd: number; dayLeftUsd: number };
export type SpawnDecision = SpawnGrant | SpawnDenial;

export type SpawnRequest = {
  store: Pick<Store, "spendWithin" | "openRunsBefore">;
  limits: ResolvedLimits;
  project: string;
  taskId: string;
  now: Date;
  /** The kill switch that stops this project, if any (`activeSwitch` of run/switches.ts). */
  activeSwitch: () => SwitchInfo | undefined;
  /** Most runs one question may add up. Default MAX_SPEND_RUNS. */
  scanLimit?: number;
};

/** Runs from an earlier day that never ended (a crash not recovered yet). */
export type CarriedRuns = { ids: number[]; count: number };

/** Why a stop can look unexplained: an open run counts at its reserved maximum in every later day until recovery closes it. */
function carriedNote(c: CarriedRuns): string {
  if (c.count === 0) return "";
  const shown = c.ids.join(", ") + (c.count > c.ids.length ? ", ..." : "");
  return `. ${c.count} run(s) from an earlier day never ended (run ${shown}): each counts at its reserved maximum until recovery closes it, which happens when the engine next starts`;
}

const usd = (n: number): string => n.toFixed(4);

/**
 * The decision for the next spawn of any role, as data. Order: kill switch, scan limit, task budget, daily budget.
 * The grant carries the amount to reserve for the run: the per-run limit cut to what the task and the day have left.
 * Everything already reserved counts, so parallel spawns cannot spend the same money twice.
 */
export function decideSpawn(
  limits: ResolvedLimits, task: SpendTotal, day: SpendTotal & { startIso: string; endIso: string }, sw: SwitchInfo | undefined, carried: CarriedRuns = { ids: [], count: 0 },
): SpawnDecision {
  if (sw !== undefined) return { allowed: false, reason: "kill_switch", detail: `${sw.name} set by ${sw.source}${sw.by === "unknown" ? "" : ` (${sw.by})`} at ${sw.at}` };
  if (task.truncated || day.truncated) {
    return { allowed: false, reason: "spend_scan_limit", detail: `more than the limit of runs to add up for ${task.truncated ? "the task" : "the day"}: stopped, a person must look. ${formatDailyBudget(reportOf(limits, day, day))}` };
  }
  const taskLeft = limits.task_budget_usd - task.usd;
  if (taskLeft < MIN_RESERVE_USD) return { allowed: false, reason: "task_budget", detail: `${usd(task.usd)} of ${limits.task_budget_usd} USD spent or reserved for this task` };
  const dayLeft = limits.daily_budget_usd - day.usd;
  if (dayLeft < MIN_RESERVE_USD) return { allowed: false, reason: "daily_budget", detail: `${formatDailyBudget(reportOf(limits, day, day))}${carriedNote(carried)}` };
  return { allowed: true, reservedUsd: Math.min(limits.run_budget_usd, taskLeft, dayLeft), taskLeftUsd: taskLeft, dayLeftUsd: dayLeft };
}

function decide(req: SpawnRequest): SpawnDecision {
  const { limits, project, taskId, now } = req;
  const limit = req.scanLimit ?? MAX_SPEND_RUNS;
  const day = dayWindow(now, limits.budget_time_zone);
  const base = { project, fallbackUsd: limits.run_budget_usd, limit };
  const task = req.store.spendWithin({ ...base, taskId });
  const today = req.store.spendWithin({ ...base, startIso: day.startIso, endIso: day.endIso });
  return decideSpawn(limits, task, { ...today, ...day }, req.activeSwitch(), req.store.openRunsBefore(project, day.startIso, 5));
}

/** Read-only answer, for a caller that only wants to know. It does not reserve: use `reserveWithBudget` to spawn. */
export function maySpawn(req: SpawnRequest): SpawnDecision {
  return decide(req);
}

export type Reservation = { allowed: true; run: Run; decision: SpawnGrant } | SpawnDenial;

/**
 * Ask and reserve in one write transaction: the run row, its `run.reserved` event and the check cannot be split by
 * another process. The decision is made again inside the transaction, so a pause flag written a moment ago also counts.
 * Throws StoreError MAX_RUNS_EXCEEDED like the store's own reservation. Every spawn of every role goes through here:
 * a ratchet (engine/test/ratchet/run-reservations.test.ts) keeps the store's low-level reservation out of other code.
 */
export function reserveWithBudget(req: SpawnRequest & { store: Store; role: string }): Reservation {
  const box: { decision?: SpawnDecision } = {};
  const run = req.store.reserveRunGated(req.taskId, req.role, () => {
    const d = decide(req);
    box.decision = d;
    return d.allowed ? { type: RESERVED_EVENT, payload: { usd: d.reservedUsd, role: req.role } } : undefined;
  });
  const d = box.decision;
  if (d === undefined) throw new Error("the budget gate did not run");
  if (!d.allowed) return d;
  if (run === undefined) throw new Error("the budget gate allowed the run but none was reserved");
  return { allowed: true, run, decision: d };
}
