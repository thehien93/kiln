import type { MayDispatch } from "./types.ts";

/** The shape of the circuit breaker's answer (#143, `BreakerDecision`); only `status` is read, so this module does not import it. */
export interface BreakerAnswer {
  status: string;
}

/**
 * A task goes only when the breaker is "closed". "open" and "undecided" (the breaker cannot tell) both stop the
 * dispatch of the project, and the reason names which, so the caller can tell a person. Any other value is refused too.
 */
export function breakerGate(answer: BreakerAnswer): MayDispatch {
  if (answer.status === "closed") return { allow: true };
  return { allow: false, reason: `breaker-${answer.status === "open" || answer.status === "undecided" ? answer.status : "unknown"}` };
}
