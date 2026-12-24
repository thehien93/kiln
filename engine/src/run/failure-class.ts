/** Spec 4.4 failure_class. Every way into BLOCKED in run/ has one (a test scans the sources for reasons without). */
export type FailureClass = "infra" | "env" | "verify" | "evaluate" | "spec" | "conflict" | "policy" | "security";

export const BLOCK_REASON_CLASS = {
  max_attempts: "verify",
  max_runs: "policy",
  max_infra_retries: "infra",
  budget: "policy",
  env_error: "env",
  policy: "policy",
  config: "env",
  recovery_failed: "infra",
  setup_failed: "env",
  handoff_blocked: "spec",
  replan: "spec",
  push_foreign: "policy",
  push_missing: "policy",
  push_lease_failed: "policy",
  head_not_pushed: "infra",
  no_plan_can_pass: "spec",
  plan_too_large: "spec",
  contract_objected: "spec",
  evaluator_unavailable: "env",
  evaluator_policy: "policy",
  evaluator_tampered: "policy",
  app_failed: "env",
  max_attempts_evaluate: "evaluate",
} as const satisfies Record<string, FailureClass>;

export type BlockReason = keyof typeof BLOCK_REASON_CLASS;

export function failureClassOf(reason: string): FailureClass {
  const c = (BLOCK_REASON_CLASS as Record<string, FailureClass | undefined>)[reason];
  if (c === undefined) throw new Error(`blocked reason ${JSON.stringify(reason)} has no failure_class`);
  return c;
}
