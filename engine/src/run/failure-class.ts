/**
 * Every reason run/ gives for BLOCKED (`TaskEnd.reason`). The failure_class (spec 4.4) is decided by the table row of the
 * transition into BLOCKED (state/ refuses a row without one) and written to `task.blocked`; a test scans run/ for reasons
 * that are not listed here.
 */
export const BLOCK_REASONS = [
  "max_attempts", "max_runs", "max_infra_retries", "budget", "env_error", "policy", "config", "recovery_failed", "setup_failed",
  "handoff_blocked", "replan", "push_foreign", "push_missing", "push_lease_failed", "head_not_pushed", "no_plan_can_pass",
  "plan_too_large", "contract_objected", "evaluator_unavailable", "evaluator_policy", "evaluator_tampered", "app_failed",
] as const;

export type BlockReason = (typeof BLOCK_REASONS)[number];

export function assertKnownReason(reason: string): void {
  if (!(BLOCK_REASONS as readonly string[]).includes(reason)) throw new Error(`blocked reason ${JSON.stringify(reason)} is not listed in BLOCK_REASONS`);
}
