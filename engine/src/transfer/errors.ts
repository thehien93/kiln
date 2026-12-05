// Every error of the transfer module carries a stable string `code` and a `kind`:
//   "policy"          the content is hostile or corrupt (the agent or the repo caused it). Retrying the same
//                     input gives the same answer: block the task, do not retry.
//   "infrastructure"  docker, disk, a lock or the engine's own state failed. Retrying may work.
// Errors for programming mistakes (a bad sha, ref or path argument) are not wrapped: they stay GitError/InvalidSpecError.
export type TransferErrorKind = "policy" | "infrastructure";

export type PolicyCode =
  | "BUNDLE_TOO_LARGE"
  | "BUNDLE_MALFORMED"
  | "BUNDLE_EXPANSION"
  | "BUNDLE_REFS"
  | "BUNDLE_PREREQUISITES"
  | "BUNDLE_NOT_DESCENDANT"
  | "BUNDLE_OBJECTS_INVALID"
  | "BUNDLE_TOO_MANY_COMMITS"
  | "BUNDLE_CREATE_FAILED"
  | "BUNDLE_PROCESSING_LIMIT"
  | "CLONE_VERIFY_FAILED";

export type InfrastructureCode =
  | "WORKSPACE_NOT_EMPTY"
  | "CLONE_FAILED"
  | "SHA_NOT_IN_MIRROR"
  | "ASSIGNED_SHA_MISSING"
  | "DEST_REF_MOVED"
  | "EXEC_TIMEOUT"
  | "EXEC_FAILED"
  | "DOCKER_FAILED"
  | "ENGINE_GIT_FAILED"
  | "TEMP_FILE_FAILED";

export type TransferErrorCode = PolicyCode | InfrastructureCode;

const POLICY = new Set<string>([
  "BUNDLE_TOO_LARGE", "BUNDLE_MALFORMED", "BUNDLE_EXPANSION", "BUNDLE_REFS", "BUNDLE_PREREQUISITES",
  "BUNDLE_NOT_DESCENDANT", "BUNDLE_OBJECTS_INVALID", "BUNDLE_TOO_MANY_COMMITS", "BUNDLE_CREATE_FAILED", "BUNDLE_PROCESSING_LIMIT",
  "CLONE_VERIFY_FAILED",
]);

export class TransferError extends Error {
  readonly code: TransferErrorCode;
  readonly kind: TransferErrorKind;
  constructor(code: TransferErrorCode, message: string) {
    super(message);
    this.name = "TransferError";
    this.code = code;
    this.kind = POLICY.has(code) ? "policy" : "infrastructure";
  }
}

/** True when the failure is hostile or corrupt content: block, do not retry. */
export function isPolicyError(e: unknown): e is TransferError {
  return e instanceof TransferError && e.kind === "policy";
}
