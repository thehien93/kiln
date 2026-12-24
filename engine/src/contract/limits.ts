import type { Project } from "./types.ts";

export type ResolvedLimits = {
  max_attempts: number;
  max_runs: number;
  max_infra_retries: number;
  stage_timeout_min: number;
  run_budget_usd: number;
  task_budget_usd: number;
  /** What all tasks of the project may spend in one day of `budget_time_zone`. Never "no limit": see DEFAULT_LIMITS. */
  daily_budget_usd: number;
  /** IANA time zone whose midnight starts the budget day. */
  budget_time_zone: string;
  max_concurrency: number;
  max_merge_laps: number;
  setup_infra_retries: number;
  /** True for each budget field the project file did not set: the owner is told the value is a default, not a choice. */
  budget_defaulted: { daily_budget_usd: boolean; budget_time_zone: boolean };
};

/** The values of the `limits:` line in the spec 2 example. setup_infra_retries instead follows max_infra_retries (spec 4.4). */
export const DEFAULT_LIMITS: Readonly<Omit<ResolvedLimits, "setup_infra_retries" | "budget_defaulted">> = Object.freeze({
  max_attempts: 3,
  max_runs: 20,
  max_infra_retries: 5,
  stage_timeout_min: 60,
  run_budget_usd: 3,
  task_budget_usd: 40,
  // Not in the spec 2 example: a project that sets no daily budget still has this one (docs/budget.md).
  daily_budget_usd: 100,
  budget_time_zone: "UTC",
  max_concurrency: 3,
  max_merge_laps: 5,
});

/** Every limit filled in. The project is not modified. */
export function resolveLimits(project: Pick<Project, "limits">): ResolvedLimits {
  const l = project.limits ?? {};
  const maxInfra = l.max_infra_retries ?? DEFAULT_LIMITS.max_infra_retries;
  return {
    max_attempts: l.max_attempts ?? DEFAULT_LIMITS.max_attempts,
    max_runs: l.max_runs ?? DEFAULT_LIMITS.max_runs,
    max_infra_retries: maxInfra,
    stage_timeout_min: l.stage_timeout_min ?? DEFAULT_LIMITS.stage_timeout_min,
    run_budget_usd: l.run_budget_usd ?? DEFAULT_LIMITS.run_budget_usd,
    task_budget_usd: l.task_budget_usd ?? DEFAULT_LIMITS.task_budget_usd,
    daily_budget_usd: l.daily_budget_usd ?? DEFAULT_LIMITS.daily_budget_usd,
    budget_time_zone: l.budget_time_zone ?? DEFAULT_LIMITS.budget_time_zone,
    max_concurrency: l.max_concurrency ?? DEFAULT_LIMITS.max_concurrency,
    max_merge_laps: l.max_merge_laps ?? DEFAULT_LIMITS.max_merge_laps,
    setup_infra_retries: l.setup_infra_retries ?? maxInfra,
    budget_defaulted: { daily_budget_usd: l.daily_budget_usd === undefined, budget_time_zone: l.budget_time_zone === undefined },
  };
}

/** Spec 6.1 refuses every plan when max_runs - 4 - 2 * max_attempts is not positive. */
export function limitsProblem(limits: ResolvedLimits): string | undefined {
  const floor = 4 + 2 * limits.max_attempts;
  return limits.max_runs > floor ? undefined : `max_runs (${limits.max_runs}) must exceed 4 + 2 * max_attempts (${floor}), or every plan is refused`;
}

/** True when Intl knows the IANA time zone. An offset such as "+07:00" is not accepted: the budget day must follow DST rules by name. */
export function isTimeZone(name: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}
