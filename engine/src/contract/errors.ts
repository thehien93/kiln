export type ContractIssue = { path: string; message: string };

export type ContractErrorCode =
  | "too_large"
  | "invalid_encoding"
  | "parse_error"
  | "duplicate_key"
  | "yaml_alias"
  | "yaml_too_deep"
  | "yaml_unsafe"
  | "not_json"
  | "schema_invalid"
  | "model_default"
  | "evaluator_same_as_implementer"
  | "planner_same_as_evaluator"
  | "writable_path_guardrail"
  | "invalid_path"
  | "invalid_glob"
  | "plan_invalid"
  | "handoff_invalid"
  | "verify_inconsistent"
  | "verdict_inconsistent"
  | "secret_ref_invalid"
  | "limits_invalid"
  | "unknown_service";

/** The only error this module throws for bad input. Never carries an ajv, YAML or JSON error. */
export class ContractError extends Error {
  readonly code: ContractErrorCode;
  readonly issues: readonly ContractIssue[];

  constructor(code: ContractErrorCode, issues: readonly ContractIssue[]) {
    const first = issues[0];
    const head = first === undefined ? code : `${code}: ${first.path || "/"} ${first.message}`;
    super(issues.length > 1 ? `${head} (+${issues.length - 1} more)` : head);
    this.name = "ContractError";
    this.code = code;
    this.issues = issues;
  }
}

export const MAX_ISSUES = 50;
