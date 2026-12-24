import { ContractError } from "../contract/errors.ts";
import { GRADER_ERROR_CLASS, GraderError } from "../grader/errors.ts";
import { WorkspaceError, classifyWorkspaceError } from "../workspace/index.ts";

/** Every error of the verify module has a stable `code`. */
export class VerifyError extends Error {
  readonly code: string;
  /** Set when resources of the run are still there after the error (see VerifyInfraError). */
  cleanupFailed = false;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The caller passed an argument that is not acceptable (sha, id, command, path, limit). Nothing was created. */
export class VerifyInputError extends VerifyError {
  constructor(message: string) {
    super("INVALID_INPUT", message);
  }
}

/**
 * The exported tree is not acceptable: a path escapes the checkout, a link points through another link,
 * a member is a device or hard link, or a size limit is exceeded. This is a verdict about the head
 * (the verify run fails at stage "export"), not an infrastructure problem.
 */
export class ExportRejectedError extends VerifyError {
  constructor(message: string) {
    super("EXPORT_REJECTED", message);
  }
}

/**
 * Something other than the code under test went wrong: docker did not answer, an image or container could
 * not be created or started, a helper failed. It is thrown, never returned as a result, so it cannot be
 * read as "the head failed". `cleanupFailed` is set when resources of this run are still there: remove
 * them with cleanupVerify(verifyId) or destroySlot.
 */
export class VerifyInfraError extends VerifyError {
  readonly step: string;
  readonly verifyId: string;
  constructor(step: string, verifyId: string, cause: unknown) {
    const text = cause instanceof Error ? cause.message : String(cause);
    super("VERIFY_INFRA", `verify infrastructure failed at ${step}: ${text.slice(0, 1000)}`);
    this.step = step;
    this.verifyId = verifyId;
    this.cause = cause;
  }
}

/**
 * How a caller reads each code (L11, L38), never by message text. `policy`: a verdict on the head (the run is
 * reported as failed, or this error is thrown only for a head that cannot be graded at all). `config`: the caller
 * passed something unusable. `infra`: the machine failed; it says nothing about the head and is never a failed grade.
 */
export const VERIFY_ERROR_CLASS: Readonly<Record<string, "policy" | "config" | "infra">> = Object.freeze({
  INVALID_INPUT: "config",
  EXPORT_REJECTED: "policy",
  VERIFY_INFRA: "infra",
});

/**
 * One class for any error this module can see: its own codes, the workspace codes (classifyWorkspaceError, so a
 * slot without a database is `config` and a dead DB container is `infra`) and the grader codes. An error that no
 * list knows is a defect of ours, not a verdict on the head, so it is `infra`.
 */
export function classifyVerifyError(e: unknown): "policy" | "config" | "infra" {
  if (e instanceof VerifyError) return VERIFY_ERROR_CLASS[e.code] ?? "infra";
  if (e instanceof WorkspaceError) return classifyWorkspaceError(e.code);
  if (e instanceof GraderError) return GRADER_ERROR_CLASS[e.code];
  // The kit or a caller-given glob list cannot be loaded. A head path the matcher refuses is turned into ExportRejectedError before it gets here.
  if (e instanceof ContractError) return "config";
  return "infra";
}
