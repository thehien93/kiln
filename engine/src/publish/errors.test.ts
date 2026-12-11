import assert from "node:assert/strict";
import { test } from "node:test";
import { isConfigError, isPolicyError } from "../checkpoint/index.ts";
import { CONFIG_CODES, POLICY_CODES, PublishError } from "./errors.ts";
import type { PublishErrorCode } from "./errors.ts";

type Kind = "policy" | "config" | "infrastructure";

// Listing every code here makes a new PublishErrorCode a type error until someone classifies it.
const ALL: Record<PublishErrorCode, Kind> = {
  INVALID_ARGUMENT: "config", REF_NOT_ALLOWED: "config", CI_PATH_BLOCKED: "policy", SECRET_FOUND: "policy", UNSCANNABLE: "policy",
  RANGE_TOO_LARGE: "policy", SCANNER_FAILED: "infrastructure", PUSH_REJECTED: "infrastructure", PUSH_FAILED: "infrastructure", ABORTED: "infrastructure",
  AUTH_FAILED: "infrastructure", RATE_LIMITED: "infrastructure", TOKEN_CONFIG: "config", TOKEN_UNAUTHORIZED: "infrastructure",
  TOKEN_FORBIDDEN: "infrastructure", TOKEN_NOT_FOUND: "infrastructure", TOKEN_SERVER: "infrastructure", TOKEN_MALFORMED: "infrastructure",
  TOKEN_TIMEOUT: "infrastructure", TOKEN_NETWORK: "infrastructure",
};

test("every publish error code has an explicit class, and isPolicyError follows the code, not the message", () => {
  for (const [code, kind] of Object.entries(ALL) as [PublishErrorCode, Kind][]) {
    // The message says the opposite on purpose.
    const e = new PublishError(code, kind === "infrastructure" ? "push blocked: secret CI path" : "network timeout");
    assert.equal(e.kind, kind, code);
    assert.equal(isPolicyError(e), kind === "policy", code);
    assert.equal(isConfigError(e), kind === "config", code);
  }
  assert.deepEqual([...CONFIG_CODES].sort(), Object.entries(ALL).filter(([, k]) => k === "config").map(([c]) => c).sort());
  assert.deepEqual([...POLICY_CODES].sort(), Object.entries(ALL).filter(([, k]) => k === "policy").map(([c]) => c).sort());
});
