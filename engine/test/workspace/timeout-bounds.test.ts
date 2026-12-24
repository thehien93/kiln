import assert from "node:assert/strict";
import { test } from "node:test";
import { prespawn } from "../../src/run/prespawn.ts";
import type { PrespawnPort } from "../../src/run/prespawn.ts";
import { buildCheckpoint } from "../../src/checkpoint/build.ts";
import { cloneWorkspace } from "../../src/transfer/clone.ts";
import { execOn } from "../../src/transfer/runner.ts";
import { execInContainer } from "../../src/workspace/index.ts";
import { InvalidSpecError } from "../../src/workspace/index.ts";
import { MAX_DOCKER_TIMEOUT_MS, checkTimeoutMs } from "../../src/workspace/docker-cli.ts";

// Every place where a configured limit reaches runDocker or execInContainer refuses a limit over the maximum of a docker call
// at its own boundary, and accepts the maximum itself. One constant: MAX_DOCKER_TIMEOUT_MS.
const SHA = "a".repeat(40);
const refused = (e: unknown): boolean => e instanceof InvalidSpecError && /timeoutMs|TimeoutMs/.test(e.message);
const stubRunner = { exec: async () => ({ exitCode: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, truncated: false }) };

const boundaries: Array<[string, (ms: number) => Promise<unknown>]> = [
  ["checkTimeoutMs", async (ms) => checkTimeoutMs(ms, "timeoutMs")],
  ["execInContainer", (ms) => execInContainer({ name: "c", bin: "true", secrets: [] }, { args: ["true"], timeoutMs: ms })],
  ["transfer execOn", (ms) => execOn(stubRunner as never, { args: ["true"] }, ms)],
  ["prespawn setupTimeoutMs", (ms) => prespawn({ killAll: async () => { throw new Error("stop"); } } as unknown as PrespawnPort, { setupTimeoutMs: ms } as never)],
  ["buildCheckpoint limits.timeoutMs", (ms) => buildCheckpoint(stubRunner as never, { assignedSha: SHA, limits: { timeoutMs: ms } } as never)],
  ["cloneWorkspace timeoutMs", (ms) => cloneWorkspace({} as never, stubRunner as never, { sha: SHA, base: "main", timeoutMs: ms } as never)],
];

test("each boundary refuses max + 1, 0 and a fraction at once, and does not refuse max", async () => {
  for (const [name, call] of boundaries) {
    for (const bad of [MAX_DOCKER_TIMEOUT_MS + 1, 0, 1.5]) {
      const e = await call(bad).then(() => undefined, (x: unknown) => x);
      assert.ok(refused(e), `${name} ${bad}: ${String(e)}`);
    }
    const e = await call(MAX_DOCKER_TIMEOUT_MS).then(() => undefined, (x: unknown) => x);
    assert.ok(!refused(e), `${name} accepts the maximum: ${String(e)}`);
  }
});
