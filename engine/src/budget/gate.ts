import type { ResolvedLimits } from "../contract/index.ts";
import type { SwitchInfo } from "../run/switches.ts";
import type { Run, Store } from "../store/index.ts";
import { committedUsd, RESERVED_EVENT } from "./spend.ts";
import { dayWindow } from "./window.ts";

/** Less than this is not a budget a run can start with (the CLI is given the amount with 4 decimals). */
export const MIN_RESERVE_USD = 0.0001;

export type SpawnDenial = {
  allowed: false;
  /** `kill_switch`: a pause flag. `task_budget`: the task is out of money (spec 4.2: BLOCKED). `daily_budget`: the project is out for today (the caller pauses, it does not block the task). */
  reason: "kill_switch" | "task_budget" | "daily_budget";
  detail: string;
};
export type SpawnGrant = { allowed: true; reservedUsd: number; taskLeftUsd: number; dayLeftUsd: number };
export type SpawnDecision = SpawnGrant | SpawnDenial;

export type SpawnRequest = {
  store: Pick<Store, "spendRows">;
  limits: ResolvedLimits;
  project: string;
  taskId: string;
  now: Date;
  /** The kill switch that stops this project, if any (`activeSwitch` of run/switches.ts). */
  activeSwitch: () => SwitchInfo | undefined;
};

const usd = (n: number): string => n.toFixed(4);

/**
 * The decision for the next spawn of any role, as data. Order: kill switch, task budget, daily budget.
 * The grant carries the amount to reserve for the run: the per-run limit cut to what the task and the day have left.
 * Everything already reserved counts (see runUsd), so parallel spawns cannot spend the same money twice.
 */
export function decideSpawn(limits: ResolvedLimits, taskCommittedUsd: number, dayCommittedUsd: number, sw: SwitchInfo | undefined): SpawnDecision {
  if (sw !== undefined) return { allowed: false, reason: "kill_switch", detail: `${sw.name} set by ${sw.source} at ${sw.at}` };
  const taskLeft = limits.task_budget_usd - taskCommittedUsd;
  if (taskLeft < MIN_RESERVE_USD) return { allowed: false, reason: "task_budget", detail: `${usd(taskCommittedUsd)} of ${limits.task_budget_usd} USD spent or reserved for this task` };
  const dayLeft = limits.daily_budget_usd - dayCommittedUsd;
  if (dayLeft < MIN_RESERVE_USD) {
    return { allowed: false, reason: "daily_budget", detail: `${usd(dayCommittedUsd)} of ${limits.daily_budget_usd} USD spent or reserved today (${limits.budget_time_zone})` };
  }
  return { allowed: true, reservedUsd: Math.min(limits.run_budget_usd, taskLeft, dayLeft), taskLeftUsd: taskLeft, dayLeftUsd: dayLeft };
}

function decide(req: SpawnRequest): SpawnDecision {
  const { limits, project, taskId, now } = req;
  const day = dayWindow(now, limits.budget_time_zone);
  const task = committedUsd(req.store.spendRows({ project, taskId }), limits.run_budget_usd);
  const today = committedUsd(req.store.spendRows({ project, sinceIso: day.startIso }), limits.run_budget_usd);
  return decideSpawn(limits, task, today, req.activeSwitch());
}

/** Read-only answer, for a caller that only wants to know. It does not reserve: use `reserveWithBudget` to spawn. */
export function maySpawn(req: SpawnRequest): SpawnDecision {
  return decide(req);
}

export type Reservation = { allowed: true; run: Run; decision: SpawnGrant } | SpawnDenial;

/**
 * Ask and reserve in one write transaction: the run row, its `run.reserved` event and the check cannot be split by
 * another process. The decision is made again inside the transaction, so a pause flag written a moment ago also counts.
 * Throws StoreError MAX_RUNS_EXCEEDED like Store.reserveRun. Every spawn of every role goes through here.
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

/** The amount reserved for a run, or undefined for a run with no reservation record. */
export function reservedUsdOf(store: Pick<Store, "listEvents">, taskId: string, runId: number): number | undefined {
  const e = store.listEvents(taskId).filter((x) => x.runId === runId && x.type === RESERVED_EVENT).at(-1);
  const v = (e?.payload as { usd?: unknown } | undefined)?.usd;
  return typeof v === "number" ? v : undefined;
}
