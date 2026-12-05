export type PublishErrorCode =
  | "INVALID_ARGUMENT"
  | "REF_NOT_ALLOWED"
  | "CI_PATH_BLOCKED"
  | "SECRET_FOUND"
  | "UNSCANNABLE"
  | "RANGE_TOO_LARGE"
  | "SCANNER_FAILED"
  | "PUSH_REJECTED"
  | "PUSH_FAILED"
  | "ABORTED"
  | "AUTH_FAILED"
  | "RATE_LIMITED"
  | "TOKEN_CONFIG"
  | "TOKEN_UNAUTHORIZED"
  | "TOKEN_FORBIDDEN"
  | "TOKEN_NOT_FOUND"
  | "TOKEN_SERVER"
  | "TOKEN_MALFORMED"
  | "TOKEN_TIMEOUT"
  | "TOKEN_NETWORK";

export interface PublishErrorInit {
  /** Safe facts for the caller: paths, commit ids, rule names. Never matched text, never a token. */
  details?: Readonly<Record<string, unknown>>;
  retryable?: boolean;
}

/**
 * Messages are built from fixed text plus values that were validated or
 * redacted first. The class takes no `cause`: fetch and spawn errors can carry
 * request headers or env.
 */
export class PublishError extends Error {
  readonly code: PublishErrorCode;
  readonly details: Readonly<Record<string, unknown>>;
  readonly retryable: boolean;

  constructor(code: PublishErrorCode, message: string, init: PublishErrorInit = {}) {
    super(message);
    this.name = "PublishError";
    this.code = code;
    this.details = init.details ?? {};
    this.retryable = init.retryable ?? false;
  }
}

/** A path from a repo is untrusted text: strip control characters and cap it before it goes in a message. */
export function safePath(p: string): string {
  const clean = p.replace(/[\u0000-\u001f\u007f]/g, "?");
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}
