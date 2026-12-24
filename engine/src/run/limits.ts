import { COST_EVENT } from "../budget/index.ts";
import type { Store } from "../store/index.ts";
import type { RunConfig, TaskEnd } from "./types.ts";

export { COST_EVENT };

export function spentUsd(store: Pick<Store, "listEvents">, taskId: string): number {
  return store.listEvents(taskId).filter((e) => e.type === COST_EVENT).reduce((sum, e) => sum + ((e.payload as { usd: number }).usd || 0), 0);
}

const blocked = (reason: string, detail: string): TaskEnd => ({ status: "blocked", reason, detail });

/**
 * The limits that stop a task before the next spawn (spec 4.2, "bất kỳ đang chạy trước MERGED"): attempts,
 * infra retries and budget. `max_runs` is enforced by the store's run reservation, which cannot be raced.
 */
export function limitEnd(store: Pick<Store, "getTask" | "listEvents">, cfg: RunConfig, taskId: string): TaskEnd | undefined {
  const t = store.getTask(taskId);
  if (t === undefined) throw new Error(`task ${taskId} is not in the store`);
  if (t.attempts >= cfg.limits.max_attempts) return blocked("max_attempts", `${t.attempts} of ${cfg.limits.max_attempts} attempts used`);
  if (t.infra >= cfg.limits.max_infra_retries) {
    const last = store.listEvents(taskId).filter((e) => e.type === "run.infra").at(-1);
    const why = last === undefined ? "unknown" : String((last.payload as { why?: unknown }).why ?? "unknown");
    return blocked("max_infra_retries", `${t.infra} of ${cfg.limits.max_infra_retries} infrastructure retries used; last: ${why}`);
  }
  const spent = spentUsd(store, taskId);
  if (spent >= cfg.limits.task_budget_usd) return blocked("budget", `spent ${spent.toFixed(4)} of ${cfg.limits.task_budget_usd} USD`);
  return undefined;
}

/**
 * Budget of a run: the amount reserved for it when it was admitted (per-run limit cut to what the task and the day had
 * left). A run with no reservation record gets the per-run limit cut to what the task has left.
 */
export function runBudgetUsd(store: Pick<Store, "listEvents" | "reservedUsd">, cfg: RunConfig, taskId: string, runId?: number): number {
  const reserved = runId === undefined ? undefined : store.reservedUsd(runId);
  if (reserved !== undefined) return reserved;
  const left = cfg.limits.task_budget_usd - spentUsd(store, taskId);
  return Math.max(0.0001, Math.min(cfg.limits.run_budget_usd, left));
}
