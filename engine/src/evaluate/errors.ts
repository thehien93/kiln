/**
 * How the outer loop must read the end of one evaluator run (spec 4.2 EVALUATING rows, 4.4).
 * - `verdict`: a validated verdict (accept or reject). The only result that moves the task forward.
 * - `infra`: nothing was decided (crash, stall, timeout, no or invalid verdict, docker failed). Same state, new
 *   container, counted in `infra`. It is never a reject and never an accept.
 * - `blocked`: BLOCKED now, no retry. `policy` = the evaluator or the setup broke a rule (checkout changed, same
 *   model, over budget); `config` = a person must fix the environment (unknown model, login, CLI missing).
 */
export type EvaluateClass = "policy" | "config" | "infra";

/**
 * Every code is listed here, by name and never by message text (L11, L38). `evaluate-errors.test.ts` fails when a
 * code used in this module is missing, or when a row changes class.
 * The spec's EVALUATING row says a verdict that fails the schema is infra: that is `verdict_invalid` here, even
 * though `CONTRACT_ERROR_CLASS` calls `schema_invalid` and `verdict_inconsistent` policy (that map is for files a
 * person wrote, and for output the engine will not retry). Neither map is consulted for these.
 */
/*
 * Spec 4.2, EVALUATING rows: a verdict that fails the schema, a crash, a stall or a timeout is an infra failure (same
 * state, infra+1), never a reject and never an accept. This differs from CONTRACT_ERROR_CLASS (contract/), which calls
 * an invalid verdict "policy"; the coordinator decided the spec wins here, so `verdict_invalid` is infra.
 */
export const EVALUATE_CODES = {
  evaluator_same_as_implementer: "policy",
  evaluator_model_unknown: "config",
  checkout_changed: "policy",
  checkout_refused: "policy",
  checkout_unverifiable: "infra",
  budget_exceeded: "policy",
  cli_not_started: "config",
  auth_failed: "config",
  model_config: "config",
  rate_limited: "infra",
  api_error: "infra",
  timed_out: "infra",
  stalled: "infra",
  cli_crashed: "infra",
  context_exceeded: "infra",
  output_too_large: "infra",
  verdict_missing: "infra",
  verdict_invalid: "infra",
  diff_failed: "infra",
  diff_refused: "policy",
  // required_over_budget of the brief: the task, contract or an instruction-file diff does not fit. A retry builds the same brief, so it is BLOCKED, never an infra retry.
  brief_over_budget: "policy",
  file_list_refused: "infra",
  docker_failed: "infra",
  checkout_failed: "infra",
  cleanup_failed: "infra",
  // The project config lacks what the app needs (the app port, `start`, `healthcheck`), or an argument is not valid: a person fixes it. Not a verdict.
  app_not_configured: "config",
} as const satisfies Record<string, EvaluateClass>;

export type EvaluateCode = keyof typeof EVALUATE_CODES;

export function classifyEvaluate(code: EvaluateCode): EvaluateClass {
  const c = (EVALUATE_CODES as Record<string, EvaluateClass | undefined>)[code];
  if (c === undefined) throw new Error(`evaluate code ${String(code)} is not classified`);
  return c;
}

/** A classified end of the run that is not a verdict. Thrown inside the module, returned to the caller. */
export class EvaluateFailure extends Error {
  readonly code: EvaluateCode;
  /** What the run cost before it failed, when the CLI reported it (the total of its result event). A timeout or a stall reports none: the caller then charges the budget it gave. */
  readonly costUsd?: number;
  /** True when something this evaluation created (a container, a volume, the app, a host dir) could not be removed. The caller quarantines the slot. Absent means all of it was removed. */
  readonly cleanupFailed?: boolean;
  constructor(code: EvaluateCode, message: string, costUsd?: number, cleanupFailed?: boolean) {
    super(message.slice(0, 1000));
    this.name = "EvaluateFailure";
    this.code = code;
    if (costUsd !== undefined) this.costUsd = costUsd;
    if (cleanupFailed === true) this.cleanupFailed = true;
  }
  get class(): EvaluateClass {
    return classifyEvaluate(this.code);
  }
}

/** The same failure with the cost of the paid run it came after, unless it already has one. Anything else is returned as it is. */
export function withCost(e: unknown, costUsd: number | undefined): unknown {
  if (!(e instanceof EvaluateFailure) || costUsd === undefined || e.costUsd !== undefined) return e;
  return new EvaluateFailure(e.code, e.message, costUsd, e.cleanupFailed);
}

/** The same failure marked `cleanupFailed` when `failed` is true. A failed cleanup is never dropped: anything that is not an EvaluateFailure is returned as it is, and the caller must not have one. */
export function withCleanup(e: unknown, failed: boolean): unknown {
  if (!failed || !(e instanceof EvaluateFailure) || e.cleanupFailed === true) return e;
  return new EvaluateFailure(e.code, e.message, e.costUsd, true);
}
