import { COST_EVENT, MAX_SPEND_RUNS } from "../budget/index.ts";
import { cleanPlain, say, word } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import type { Store } from "../store/index.ts";
import type { RunConfig, TaskEnd } from "./types.ts";

export { COST_EVENT };

/**
 * What the task has spent: the budget module's own sum (`Store.spendWithin`), where a run that reported no cost counts at
 * the maximum reserved for it, never at 0 (an unknown cost is not a free run). More runs than the scan reads: the amount
 * is only a lower bound, so the task counts as having spent everything (fail closed).
 */
export function spentUsd(store: Pick<Store, "spendWithin">, cfg: Pick<RunConfig, "project" | "limits">, taskId: string): number {
  const s = store.spendWithin({ project: cfg.project.id, taskId, fallbackUsd: cfg.limits.run_budget_usd, limit: MAX_SPEND_RUNS });
  return s.truncated ? Number.POSITIVE_INFINITY : s.usd;
}

const blocked = (reason: string, detail: CleanText): TaskEnd => ({ status: "blocked", reason, detail });

/**
 * The limits that stop a task before the next spawn (spec 4.2, "bất kỳ đang chạy trước MERGED"): attempts,
 * infra retries and budget. `max_runs` is enforced by the store's run reservation, which cannot be raced.
 */
export function limitEnd(store: Pick<Store, "getTask" | "listEvents" | "spendWithin">, cfg: RunConfig, taskId: string): TaskEnd | undefined {
  const t = store.getTask(taskId);
  if (t === undefined) throw new Error(`task ${taskId} is not in the store`);
  if (t.attempts >= cfg.limits.max_attempts) return blocked("max_attempts", say`${t.attempts} of ${cfg.limits.max_attempts} attempts used`);
  if (t.infra >= cfg.limits.max_infra_retries) {
    const last = store.listEvents(taskId).filter((e) => e.type === "run.infra").at(-1);
    const why = last === undefined ? "unknown" : String((last.payload as { why?: unknown }).why ?? "unknown");
    return blocked("max_infra_retries", say`${t.infra} of ${cfg.limits.max_infra_retries} infrastructure retries used; last: ${cleanPlain(why, 500)}`);
  }
  const spent = spentUsd(store, cfg, taskId);
  if (spent >= cfg.limits.task_budget_usd) return blocked("budget", say`spent ${word(spent.toFixed(4))} of ${cfg.limits.task_budget_usd} USD`);
  return undefined;
}

/**
 * Budget of a run: the amount reserved for it when it was admitted (per-run limit cut to what the task and the day had
 * left). A run with no reservation record gets the per-run limit cut to what the task has left.
 */
export function runBudgetUsd(store: Pick<Store, "spendWithin" | "reservedUsd">, cfg: RunConfig, taskId: string, runId?: number): number {
  const reserved = runId === undefined ? undefined : store.reservedUsd(runId);
  if (reserved !== undefined) return reserved;
  const left = cfg.limits.task_budget_usd - spentUsd(store, cfg, taskId);
  return Math.max(0.0001, Math.min(cfg.limits.run_budget_usd, left));
}
