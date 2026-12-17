import { GitError } from "../git/index.ts";
import { ContractError } from "../contract/errors.ts";

export type GraderErrorCode =
  | "invalid_path" | "path_conflict" | "bad_listing" | "invalid_task" | "invalid_guardrail_list"
  | "kit_config" | "invalid_input" | "too_large" | "git_failed";

/** The grader tree cannot be built. It says nothing about the head: the caller must not treat it as a pass. */
export class GraderError extends Error {
  readonly code: GraderErrorCode;
  constructor(code: GraderErrorCode, message: string) {
    super(message);
    this.name = "GraderError";
    this.code = code;
  }
}

/** How a caller reads each code (L11): never by message text. `infra`: git misbehaved, retry may help. `policy`: the head's content cannot be graded. `config`: the caller passed something unusable. */
export const GRADER_ERROR_CLASS: Readonly<Record<GraderErrorCode, "infra" | "policy" | "config">> = Object.freeze({
  invalid_path: "policy",
  path_conflict: "policy",
  bad_listing: "infra",
  invalid_task: "config",
  // `.kiln/guardrail-paths` at base is not a usable list (not UTF-8, not a regular file, a bad or negated glob).
  invalid_guardrail_list: "policy",
  // kit/guardrail-paths or kit/manifest-fields cannot be loaded.
  kit_config: "config",
  // A sha or a caller-given glob that is not valid.
  invalid_input: "config",
  // A file the grader reads is over its size limit.
  too_large: "policy",
  git_failed: "infra",
});

/**
 * Every error that leaves a public function of this module is a GraderError (L38), classified by code and never by
 * message: a GitError or ContractError from below is mapped here. Anything else is a bug and is rethrown as it is.
 */
export function toGraderError(e: unknown, fallback: GraderErrorCode = "git_failed"): unknown {
  if (e instanceof GraderError) return e;
  if (e instanceof GitError) {
    if (e.code === "OUTPUT_LIMIT") return new GraderError("too_large", "a file is over its size limit");
    if (e.code === "INVALID_ARGUMENT") return new GraderError("invalid_input", e.message);
    return new GraderError("git_failed", `git failed (${e.code})`);
  }
  if (e instanceof ContractError) return new GraderError(fallback, e.message.slice(0, 300));
  return e;
}
