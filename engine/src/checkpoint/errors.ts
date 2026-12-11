import { PublishError } from "../publish/index.ts";
import { TransferError } from "../transfer/index.ts";

// Same convention as the transfer module:
//   "policy"          hostile or corrupt content (the agent or the repo caused it): block, do not retry.
//   "infrastructure"  docker, disk or the engine's own state: the caller retries with a bound.
export type CheckpointErrorCode =
  | "BAD_REQUEST"
  | "UNSUPPORTED_ROLE"
  | "BAD_STEP_ID"
  | "WORKSPACE_ADD_FAILED"
  | "WORKSPACE_TOO_LARGE"
  | "TREE_LISTING_TOO_LARGE"
  | "H8A_INVARIANT"
  | "NOT_ONE_COMMIT"
  | "BRANCH_MOVED"
  | "HANDOFF_INVALID"
  | "ASSIGNMENT_MISSING"
  | "SCRATCH_FAILED";

const POLICY = new Set<CheckpointErrorCode>(["BAD_STEP_ID", "WORKSPACE_ADD_FAILED", "WORKSPACE_TOO_LARGE", "TREE_LISTING_TOO_LARGE", "NOT_ONE_COMMIT"]);

export class CheckpointError extends Error {
  readonly code: CheckpointErrorCode;
  readonly kind: "policy" | "infrastructure";
  constructor(code: CheckpointErrorCode, message: string) {
    super(message);
    this.name = "CheckpointError";
    this.code = code;
    this.kind = POLICY.has(code) ? "policy" : "infrastructure";
  }
}

/** True when the failure is hostile or corrupt content (checkpoint, transfer or push guard error): block the task, do not retry. */
export function isPolicyError(e: unknown): boolean {
  return (e instanceof CheckpointError || e instanceof TransferError || e instanceof PublishError) && e.kind === "policy";
}

/** True when the engine or its configuration is wrong (a bad ref, argument or token setup): block the task at once, do not retry. */
export function isConfigError(e: unknown): boolean {
  return e instanceof PublishError && e.kind === "config";
}
