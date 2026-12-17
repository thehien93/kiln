import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { classifyWorkspaceError, WORKSPACE_ERROR_CLASSES } from "../../src/workspace/index.ts";

test("every error code in errors.ts is classified as policy, config or infra, and the list has no stale code", async () => {
  const src = await readFile(new URL("../../src/workspace/errors.ts", import.meta.url), "utf8");
  const codes = [...src.matchAll(/super\(\s*"([A-Z_]+)"/g)].map((m) => m[1] ?? "");
  assert.ok(codes.length >= 11, "found the codes");
  for (const code of codes) assert.ok(["policy", "config", "infra"].includes(classifyWorkspaceError(code)), code);
  assert.deepEqual(Object.keys(WORKSPACE_ERROR_CLASSES).sort(), [...codes].sort());
  assert.throws(() => classifyWorkspaceError("NEW_UNLISTED_CODE"), /not classified/);
  assert.equal(classifyWorkspaceError("DB_FAILED"), "infra");
  assert.equal(classifyWorkspaceError("INVALID_SPEC"), "config");
});
