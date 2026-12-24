export type PrErrorCode =
  | "BAD_ARGUMENT"
  | "GITHUB_REFUSED"
  | "GITHUB_UNAVAILABLE"
  | "OUTCOME_UNKNOWN"
  | "BAD_ANSWER"
  | "AMBIGUOUS_PR"
  | "SECRET_IN_BODY"
  | "NOT_OWNED";

export type PrErrorClass = "policy" | "config" | "infra";

/**
 * Every code has one class (L11, L38): policy = the content is what is wrong, config = the engine or its token is
 * wrong, infra = GitHub gave no usable answer. A code that is not listed here fails the test that lists them all.
 */
export const PR_ERROR_CLASS: Readonly<Record<PrErrorCode, PrErrorClass>> = {
  BAD_ARGUMENT: "config",
  GITHUB_REFUSED: "config",
  GITHUB_UNAVAILABLE: "infra",
  OUTCOME_UNKNOWN: "infra",
  BAD_ANSWER: "infra",
  AMBIGUOUS_PR: "policy",
  SECRET_IN_BODY: "policy",
  NOT_OWNED: "policy",
};

/** Messages are fixed text plus validated numbers and rule names: never a token, never text from an agent. */
export class PrError extends Error {
  readonly code: PrErrorCode;
  readonly kind: PrErrorClass;
  /** The HTTP status of a refusal, when there was one. */
  readonly status: number | undefined;
  constructor(code: PrErrorCode, message: string, status?: number) {
    super(message);
    this.name = "PrError";
    this.code = code;
    this.kind = PR_ERROR_CLASS[code];
    this.status = status;
  }
}
