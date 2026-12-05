/** Every error of the verify module has a stable `code`. */
export class VerifyError extends Error {
  readonly code: string;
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
  cleanupFailed = false;
  constructor(step: string, verifyId: string, cause: unknown) {
    const text = cause instanceof Error ? cause.message : String(cause);
    super("VERIFY_INFRA", `verify infrastructure failed at ${step}: ${text.slice(0, 1000)}`);
    this.step = step;
    this.verifyId = verifyId;
    this.cause = cause;
  }
}
