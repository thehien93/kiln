import assert from "node:assert/strict";
import { test } from "node:test";
import { docker } from "./docker-cli.ts";
import { DockerCommandError, ExecCallbackError } from "./errors.ts";

// Error texts of docker are masked first and cut after. The other order leaves the start of a secret at the cut.

const SECRET = Array.from({ length: 12 }, (_, i) => (i * 7919 + 4093).toString(36)).join("-");
const MARK = "[redacted]";

test("docker(): a secret across the cut of 2048 characters", async () => {
  for (const before of [2000, 2030, 2047]) {
    // Node stands in for the docker client: it prints the text on stderr and fails.
    const script = `process.stderr.write(${JSON.stringify("z".repeat(before) + SECRET)}); process.exitCode = 3`;
    await assert.rejects(docker(["-e", script], { timeoutMs: 120_000, bin: process.execPath, secrets: [SECRET] }), (e: unknown) => {
      assert.ok(e instanceof DockerCommandError);
      const tail = e.message.slice(e.message.lastIndexOf("z") + 1);
      assert.ok(tail !== "" && MARK.startsWith(tail), `after the text stands ${tail}`);
      return true;
    });
  }
});

test("ExecCallbackError: a secret across the cut of 500 characters", () => {
  for (const before of [450, 480, 499]) {
    const { message } = new ExecCallbackError(new Error("z".repeat(before) + SECRET), [SECRET]);
    const tail = message.slice(message.lastIndexOf("z") + 1);
    assert.ok(tail !== "" && MARK.startsWith(tail), `after the text stands ${tail}`);
  }
});
