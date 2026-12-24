import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EVALUATE_CODES, EvaluateFailure, classifyEvaluate, withCleanup, withCost } from "./errors.ts";
import type { EvaluateCode } from "./errors.ts";

const dir = fileURLToPath(new URL(".", import.meta.url));

test("every code used in this module is classified, and the table has no stale code", () => {
  const used = new Set<string>();
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
    for (const m of readFileSync(`${dir}${f}`, "utf8").matchAll(/new EvaluateFailure\(\s*"([a-z_]+)"/g)) used.add(m[1]!);
  }
  for (const c of used) assert.ok(c in EVALUATE_CODES, `${c} is not classified`);
  for (const c of Object.keys(EVALUATE_CODES)) assert.ok(used.has(c), `${c} is never raised: remove it or raise it`);
  assert.throws(() => classifyEvaluate("not_a_code" as EvaluateCode), /not classified/);
});

test("each code keeps its class (spec 4.2 and 4.4): an infra failure is never a verdict", () => {
  const expected: Record<EvaluateCode, string> = {
    evaluator_same_as_implementer: "policy", evaluator_model_unknown: "config", checkout_changed: "policy", checkout_refused: "policy", checkout_unverifiable: "infra",
    budget_exceeded: "policy", cli_not_started: "config", auth_failed: "config", model_config: "config", rate_limited: "infra", api_error: "infra",
    timed_out: "infra", stalled: "infra", cli_crashed: "infra", context_exceeded: "infra", output_too_large: "infra", verdict_missing: "infra",
    verdict_invalid: "infra", diff_failed: "infra", diff_refused: "policy", brief_over_budget: "policy", file_list_refused: "infra", docker_failed: "infra", checkout_failed: "infra", cleanup_failed: "infra", app_not_configured: "config",
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(EVALUATE_CODES).sort());
  for (const [c, cls] of Object.entries(expected)) assert.equal(classifyEvaluate(c as EvaluateCode), cls, c);
  assert.equal(new EvaluateFailure("checkout_changed", "x").class, "policy");
});

test("withCost adds the cost of the paid run once, keeps the code and the class, and leaves other errors alone", () => {
  const plain = new EvaluateFailure("checkout_changed", "x");
  assert.equal(plain.costUsd, undefined);
  const priced = withCost(plain, 0.5) as EvaluateFailure;
  assert.deepEqual([priced.code, priced.class, priced.costUsd, priced.message], ["checkout_changed", "policy", 0.5, "x"]);
  assert.equal((withCost(priced, 9) as EvaluateFailure).costUsd, 0.5, "a cost already known is not replaced");
  assert.equal(withCost(plain, undefined), plain);
  const other = new Error("y");
  assert.equal(withCost(other, 1), other);
});

test("withCleanup marks a failure once, keeps its code, class and cost, and does nothing when the cleanup went", () => {
  const f = new EvaluateFailure("stalled", "silent", 0.2);
  const marked = withCleanup(f, true) as EvaluateFailure;
  assert.deepEqual([marked.code, marked.class, marked.costUsd, marked.cleanupFailed, marked.message], ["stalled", "infra", 0.2, true, "silent"]);
  assert.equal(withCleanup(f, false), f);
  assert.equal(f.cleanupFailed, undefined);
  assert.equal((withCost(marked, 9) as EvaluateFailure).cleanupFailed, true, "adding a cost keeps the mark");
});
