export type ContextErrorCode = "invalid_input" | "skill_missing" | "base_unavailable";

/** Thrown for caller bugs and missing base files. Expected outcomes (over budget, plan refused) are result values. */
export class ContextError extends Error {
  readonly code: ContextErrorCode;

  constructor(code: ContextErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ContextError";
    this.code = code;
  }
}
