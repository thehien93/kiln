import type { Project } from "./types.ts";

export type ResolvedLimits = {
  max_attempts: number;
  max_runs: number;
  max_infra_retries: number;
  stage_timeout_min: number;
  run_budget_usd: number;
  task_budget_usd: number;
  max_concurrency: number;
  max_merge_laps: number;
  setup_infra_retries: number;
};

/** The values of the `limits:` line in the spec 2 example. setup_infra_retries instead follows max_infra_retries (spec 4.4). */
export const DEFAULT_LIMITS: Readonly<Omit<ResolvedLimits, "setup_infra_retries">> = Object.freeze({
  max_attempts: 3,
  max_runs: 20,
  max_infra_retries: 5,
  stage_timeout_min: 60,
  run_budget_usd: 3,
  task_budget_usd: 40,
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
    max_concurrency: l.max_concurrency ?? DEFAULT_LIMITS.max_concurrency,
    max_merge_laps: l.max_merge_laps ?? DEFAULT_LIMITS.max_merge_laps,
    setup_infra_retries: l.setup_infra_retries ?? maxInfra,
  };
}

/** Spec 6.1 refuses every plan when max_runs - 4 - 2 * max_attempts is not positive. */
export function limitsProblem(limits: ResolvedLimits): string | undefined {
  const floor = 4 + 2 * limits.max_attempts;
  return limits.max_runs > floor ? undefined : `max_runs (${limits.max_runs}) must exceed 4 + 2 * max_attempts (${floor}), or every plan is refused`;
}
