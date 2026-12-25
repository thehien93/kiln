import { APP_DEFAULT_MS } from "../evaluate/index.ts";
import { DOCKER_CALL_MS, EXTRACT_MS, INTEGRITY_LIMITS, VERIFY_DEFAULT_MS } from "../verify/index.ts";
import type { RunConfig } from "./types.ts";

/**
 * Slack on top of the limits a step already has, for the docker calls that have a limit of their own (`DOCKER_CALL_MS`) but no
 * share of the stage limits: the volumes, the helper containers, the inspects, the removals. Fifteen of them in a row, each at its
 * own limit, is more than any verify or evaluation makes; if a step still runs longer, its keepalive has ended and the
 * scheduler's stall watch ends the run.
 */
export const STEP_MARGIN_MS = 15 * DOCKER_CALL_MS;

/** Install and rebuild, two extractions (checkout, grader files) and two integrity checks: what `prepareHead` can take. */
const PREPARE_MS = VERIFY_DEFAULT_MS.install + VERIFY_DEFAULT_MS.rebuild + 2 * EXTRACT_MS + 2 * INTEGRITY_LIMITS.timeoutMs;

/**
 * How many times the verify of one head grades it. One today; PR #179 (graded verify) grades the base version of the guarded files and
 * then the branch version, so two. The limit assumes the larger number, so that it is right after either merge order.
 */
export const GRADED_RUNS = 2;

/** The longest a verify of one head can take by its own limits (the verify of a head with default stage limits, `GRADED_RUNS` times) plus the margin. */
export const VERIFY_STEP_LIMIT_MS = GRADED_RUNS * (PREPARE_MS + VERIFY_DEFAULT_MS.verify) + STEP_MARGIN_MS;

/** An evaluation: ONE app sequence (prepare, generate, health: the GRADED_RUNS belong to the verify step only), then the evaluator agent at `stage_timeout_min`, plus the margin. */
export const evaluateLimitMs = (cfg: Pick<RunConfig, "limits">): number =>
  PREPARE_MS + APP_DEFAULT_MS.generate + APP_DEFAULT_MS.health + cfg.limits.stage_timeout_min * 60_000 + STEP_MARGIN_MS;

/** A contract review: the evaluator agent at `stage_timeout_min`, plus the margin. */
export const reviewLimitMs = (cfg: Pick<RunConfig, "limits">): number => cfg.limits.stage_timeout_min * 60_000 + STEP_MARGIN_MS;
