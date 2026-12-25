import type { ContractErrorCode } from "./errors.ts";

export type ContractErrorClass = "policy" | "config";

/**
 * Every code is classified here, by name and never by message text. The Record type makes a new code in
 * `ContractErrorCode` fail typecheck until it is listed, and error-class.test.ts checks the list against errors.ts.
 * - policy: untrusted output (agent, container, evaluator) that broke a rule. The caller never reads it as success.
 * - config: the project or task files a person wrote are wrong; a person must fix them.
 * No code is infra: this module does no I/O, so an I/O or timeout problem never becomes a ContractError.
 */
export const CONTRACT_ERROR_CLASS: Readonly<Record<ContractErrorCode, ContractErrorClass>> = Object.freeze({
  too_large: "policy",
  invalid_encoding: "policy",
  parse_error: "policy",
  duplicate_key: "policy",
  yaml_alias: "policy",
  yaml_too_deep: "policy",
  yaml_unsafe: "policy",
  not_json: "policy",
  schema_invalid: "policy",
  model_default: "config",
  evaluator_same_as_implementer: "config",
  planner_same_as_evaluator: "config",
  writable_path_guardrail: "config",
  invalid_path: "config",
  invalid_glob: "config",
  plan_invalid: "policy",
  handoff_invalid: "policy",
  verify_inconsistent: "policy",
  verdict_inconsistent: "policy",
  secret_ref_invalid: "config",
  limits_invalid: "config",
  unknown_service: "config",
});
