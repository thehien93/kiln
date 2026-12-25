export type IntakeErrorCode = "READINESS_LLM_FAILED" | "INVALID_INPUT" | "READINESS_UNAVAILABLE";

export type IntakeErrorClass = "config" | "infra";

/** By name, never by message. READINESS_LLM_FAILED is infra: the engine retries later and the ticket stays where it is. */
export const INTAKE_ERROR_CLASS: Readonly<Record<IntakeErrorCode, IntakeErrorClass>> = Object.freeze({
  READINESS_LLM_FAILED: "infra",
  INVALID_INPUT: "config",
  /** The evaluate role has no usable HTTPS model API (missing, a runtime without one, a bad model name, no key). A person fixes the setup. */
  READINESS_UNAVAILABLE: "config",
});

/** Messages are fixed text: no model output, no ticket text. */
export class IntakeError extends Error {
  readonly code: IntakeErrorCode;
  constructor(code: IntakeErrorCode, message: string) {
    super(message);
    this.name = "IntakeError";
    this.code = code;
  }
  get errorClass(): IntakeErrorClass {
    return INTAKE_ERROR_CLASS[this.code];
  }
}
