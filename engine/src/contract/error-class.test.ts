import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CONTRACT_ERROR_CLASS } from "./error-class.ts";

test("every ContractErrorCode in errors.ts is classified, and nothing else is", () => {
  const src = readFileSync(new URL("./errors.ts", import.meta.url), "utf8");
  const union = /export type ContractErrorCode =([\s\S]*?);/.exec(src)?.[1] ?? "";
  const codes = [...union.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!).sort();
  assert.ok(codes.length > 10);
  assert.deepEqual(Object.keys(CONTRACT_ERROR_CLASS).sort(), codes);
});

test("verdict_inconsistent is a policy error: a contradicting verdict is never read as accept", () => {
  assert.equal(CONTRACT_ERROR_CLASS.verdict_inconsistent, "policy");
});
