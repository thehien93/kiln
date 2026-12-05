import type { Plan, ResolvedLimits } from "../contract/index.ts";
import { ContextError } from "./errors.ts";

/** Steps per implement run (spec 5.7 and 6.1). */
export const DEFAULT_STEPS_PER_RUN = 3;
/** Runs that are not implement runs of the plan: plan, evaluate, rebase and one spare (the "4" in spec 6.1). */
export const FIXED_RUNS = 4;

export type PlanLimitOptions = {
  /** K, the steps one run may finish. Default 3. */
  stepsPerRun?: number;
  /** Average cost of a run from the project's metrics (spec 9). When absent `limits.run_budget_usd` is used. */
  avgRunCostUsd?: number;
};

/** A reason a planner can act on: it carries the numbers and what to change. */
export type PlanRejection =
  | { code: "no_run_capacity"; message: string; maxRuns: number; maxAttempts: number; reserved: number }
  | { code: "too_many_steps"; message: string; steps: number; maxSteps: number; stepsPerRun: number; maxRuns: number; maxAttempts: number }
  | {
      code: "over_cost";
      message: string;
      steps: number;
      estimatedRuns: number;
      costPerRunUsd: number;
      costSource: "metric" | "run_budget_usd";
      estimatedCostUsd: number;
      taskBudgetUsd: number;
      /** Largest step count that fits the task budget at this cost per run (0 when even the fixed runs do not fit). */
      maxStepsForBudget: number;
    };

export type PlanBudgetCheck = { ok: true; estimatedRuns: number; estimatedCostUsd: number } | { ok: false; rejections: PlanRejection[] };

/**
 * Spec 6.1 gate. Rejects a plan with steps > K * (max_runs - 4 - 2 * max_attempts), and a plan whose cost
 * estimate exceeds task_budget_usd. The estimate is (4 fixed runs + ceil(steps / K) implement runs) times the
 * cost per run. Fix-attempt runs are not added: the reserve 2 * max_attempts in the step formula already
 * covers them and the spec's "runs needed" is the plan's own work. Pure: the same inputs give the same answer.
 */
export function checkPlanBudget(plan: Pick<Plan, "steps">, limits: ResolvedLimits, options: PlanLimitOptions = {}): PlanBudgetCheck {
  const k = options.stepsPerRun ?? DEFAULT_STEPS_PER_RUN;
  if (!Number.isInteger(k) || k < 1) throw new ContextError("invalid_input", "stepsPerRun must be a positive integer");
  const metric = options.avgRunCostUsd;
  if (metric !== undefined && !(Number.isFinite(metric) && metric > 0)) {
    throw new ContextError("invalid_input", "avgRunCostUsd must be a positive number");
  }
  const steps = plan.steps.length;
  const rejections: PlanRejection[] = [];

  const reserved = FIXED_RUNS + 2 * limits.max_attempts;
  const capacity = limits.max_runs - reserved;
  if (capacity <= 0) {
    rejections.push({
      code: "no_run_capacity",
      message: `max_runs (${limits.max_runs}) leaves no run for implementation after ${reserved} reserved runs (4 + 2 x max_attempts ${limits.max_attempts}). Raise max_runs or lower max_attempts in project.yaml; no plan can pass.`,
      maxRuns: limits.max_runs, maxAttempts: limits.max_attempts, reserved,
    });
  } else {
    const maxSteps = k * capacity;
    if (steps > maxSteps) {
      rejections.push({
        code: "too_many_steps",
        message: `The plan has ${steps} steps but at most ${maxSteps} fit (${k} x (${limits.max_runs} max_runs - 4 - 2 x ${limits.max_attempts} max_attempts)). Merge steps or split the ticket.`,
        steps, maxSteps, stepsPerRun: k, maxRuns: limits.max_runs, maxAttempts: limits.max_attempts,
      });
    }
  }

  const costPerRunUsd = metric ?? limits.run_budget_usd;
  const estimatedRuns = FIXED_RUNS + Math.ceil(steps / k);
  const estimatedCostUsd = estimatedRuns * costPerRunUsd;
  if (estimatedCostUsd > limits.task_budget_usd) {
    const affordableRuns = Math.floor(limits.task_budget_usd / costPerRunUsd);
    const maxStepsForBudget = Math.max(0, affordableRuns - FIXED_RUNS) * k;
    rejections.push({
      code: "over_cost",
      message: `The estimated cost ${estimatedCostUsd} USD (${estimatedRuns} runs x ${costPerRunUsd} USD) is over task_budget_usd ${limits.task_budget_usd}. At most ${maxStepsForBudget} steps fit the budget. Merge steps or split the ticket.`,
      steps, estimatedRuns, costPerRunUsd, costSource: metric === undefined ? "run_budget_usd" : "metric",
      estimatedCostUsd, taskBudgetUsd: limits.task_budget_usd, maxStepsForBudget,
    });
  }
  return rejections.length > 0 ? { ok: false, rejections } : { ok: true, estimatedRuns, estimatedCostUsd };
}
