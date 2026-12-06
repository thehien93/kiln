import type { ExitReason } from "../adapters/agent/index.ts";

/**
 * What the loop does after a run that ended with this exit reason (spec 4.4 and the owner's notes on PR #60).
 * - `finished`: use the handoff.
 * - `infra`: retry with backoff, counted in `infra` (not in `attempts`).
 * - `attempt`: the run is lost and counts one attempt; a fresh run starts from the crash handoff.
 * - `env`: the environment is wrong (model name, CLI, login). Stop and tell a person; a retry cannot cure it.
 * - `policy`: stop, BLOCKED, no retry.
 */
export type RunAction = "finished" | "infra" | "attempt" | "env" | "policy";

export function actionFor(reason: ExitReason): RunAction {
  switch (reason) {
    case "finished":
      return "finished";
    case "stalled":
    case "timed_out":
    case "rate_limited":
    case "api_error":
      return "infra";
    case "context_exceeded":
    case "output_invalid":
      return "attempt";
    case "config_error":
    case "cli_start_failed":
      return "env";
    case "budget_exceeded":
      return "policy";
    case "aborted":
      return "infra";
    default: {
      const never: never = reason;
      throw new Error(`unhandled exit reason ${String(never)}`);
    }
  }
}

const BASE_MS = 10_000;
const CAP_MS = 5 * 60_000;

/** Spec 4.3: `min(10s x 2^(n-1), 5m)` for the n-th infrastructure retry. */
export function backoffMs(infraCount: number): number {
  if (!Number.isInteger(infraCount) || infraCount < 1) return 0;
  return Math.min(BASE_MS * 2 ** Math.min(infraCount - 1, 20), CAP_MS);
}
