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
  // Each code pinned on its own: changing the class of any one of them fails here.
  const expected: Record<string, string> = {
    INVALID_SPEC: "config", SLOT_EXISTS: "config", SLOT_NAME_CONFLICT: "config", EXEC_CALLBACK_FAILED: "config",
    DOCKER_UNAVAILABLE: "infra", DOCKER_COMMAND_FAILED: "infra", DOCKER_TIMEOUT: "infra", SLOT_CREATE_FAILED: "infra", SLOT_DESTROY_FAILED: "infra",
    IMAGE_BUILD_FAILED: "infra", PROXY_START_FAILED: "infra", DB_FAILED: "infra",
  };
  for (const [c, cls] of Object.entries(expected)) assert.equal(classifyWorkspaceError(c), cls, c);
  assert.deepEqual(Object.keys(expected).sort(), [...codes].sort());
});
