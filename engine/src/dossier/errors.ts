export type DossierErrorCode =
  | "bad_name"
  | "symlink"
  | "not_directory"
  | "exists"
  | "missing"
  | "too_large"
  | "frozen"
  | "corrupt"
  | "mismatch"
  | "io";

/** Every failure of this module that is not a bad-input value. Invalid handoffs are returned, not thrown. */
export class DossierError extends Error {
  readonly code: DossierErrorCode;

  constructor(code: DossierErrorCode, message: string, options?: { cause?: unknown }) {
    super(`${code}: ${message}`, options);
    this.name = "DossierError";
    this.code = code;
  }
}
