export type GraderErrorCode = "invalid_path" | "path_conflict" | "bad_listing" | "invalid_task";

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
});
