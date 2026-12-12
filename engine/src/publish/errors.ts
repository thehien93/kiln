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

/**
 * Codes that mean the content of the push is what is wrong (the agent or the repo caused it): a retry cannot
 * help, so the task is blocked. Every other code is infrastructure (network, auth, rate limit, scanner crash,
 * lock loss) or an engine mistake (CONFIG_CODES). New codes are infrastructure
 * until they are listed, which fails towards a bounded retry, never towards "done".
 */
export const POLICY_CODES: ReadonlySet<PublishErrorCode> = new Set<PublishErrorCode>(["CI_PATH_BLOCKED", "SECRET_FOUND", "UNSCANNABLE", "RANGE_TOO_LARGE"]);

/**
 * Codes that mean the engine or its configuration is wrong (a bad argument, a ref outside kiln/, a token setup
 * that cannot work): a retry repeats the same mistake, so the task is blocked at once with its own reason and
 * no infra retry is spent. Listed explicitly, like POLICY_CODES: a new code stays infrastructure until listed.
 */
export const CONFIG_CODES: ReadonlySet<PublishErrorCode> = new Set<PublishErrorCode>(["INVALID_ARGUMENT", "REF_NOT_ALLOWED", "TOKEN_CONFIG"]);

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
  readonly kind: "policy" | "config" | "infrastructure";

  constructor(code: PublishErrorCode, message: string, init: PublishErrorInit = {}) {
    super(message);
    this.name = "PublishError";
    this.code = code;
    this.details = init.details ?? {};
    this.retryable = init.retryable ?? false;
    this.kind = POLICY_CODES.has(code) ? "policy" : CONFIG_CODES.has(code) ? "config" : "infrastructure";
  }
}

/** A path from a repo is untrusted text: strip control characters and cap it before it goes in a message. */
export function safePath(p: string): string {
  const clean = p.replace(/[\u0000-\u001f\u007f]/g, "?");
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}
