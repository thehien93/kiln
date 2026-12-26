export type Level = "error" | "warn" | "info";

/** Every code a finding can have, with its class (L11, L38): `policy` the project breaks the contract, `config` the setup is wrong or incomplete, `infra` GitHub or the disk gave no usable answer. */
export const FINDING_CLASS = {
  contract_invalid: "config",
  repo_unsupported: "config",
  placeholder_left: "config",
  remote_invalid: "config",
  required_checks_empty: "config",
  token_missing: "config",
  evaluator_missing: "config",
  evaluator_runtime: "config",
  evaluator_same_model: "policy",
  evaluator_key_missing: "config",
  evaluator_app_missing: "config",
  app_login_missing: "config",
  app_login_shape: "config",
  app_login_mismatch: "policy",
  app_login_unproven: "infra",
  token_shape: "config",
  token_not_installation: "policy",
  token_is_user: "policy",
  token_unproven: "policy",
  token_repo_scope: "policy",
  token_rejected: "infra",
  base_unreadable: "infra",
  checks_unreadable: "infra",
  checks_malformed: "infra",
  github_unreachable: "infra",
  workflows_unreadable: "infra",
  workflow_unparsable: "policy",
  check_no_workflow: "policy",
  check_not_provable: "policy",
  check_no_trigger: "policy",
  check_filtered: "policy",
  ci_secret_on_kiln: "policy",
  ci_environment_unverified: "info",
  protection_mismatch: "policy",
  protection_unverified: "info",
  guardrail_unguarded: "policy",
  guardrail_unresolved: "policy",
  guardrail_limit: "config",
  guardrail_unreadable: "infra",
  guardrail_format_unread: "config",
  guardrail_cycle: "config",
  guardrail_source_worktree: "config",
} as const;

export type FindingCode = keyof typeof FINDING_CLASS;

export type Finding = { level: Level; code: FindingCode; message: string };

export type Report = { ok: boolean; findings: readonly Finding[] };
