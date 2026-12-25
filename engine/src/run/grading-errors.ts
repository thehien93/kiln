import { GraderError } from "../grader/index.ts";
import { VerifyError, classifyVerifyError } from "../verify/index.ts";

/**
 * How an error of the grading step is read (L11, L38), by its code and never by its message: `policy` (a head that cannot be graded: BLOCKED, no retry),
 * `config` (the caller's mistake: BLOCKED), `infra` (the machine: retried with backoff, counted). Undefined for any other error.
 */
export function gradingFailureKind(e: unknown): "policy" | "config" | "infra" | undefined {
  return e instanceof GraderError || e instanceof VerifyError ? classifyVerifyError(e) : undefined;
}
