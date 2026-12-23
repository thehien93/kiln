import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { setupVerifyEnv, WRITABLE } from "../verify/test-docker.ts";
import type { VerifyEnv } from "../verify/test-docker.ts";
import { classifySetupFailure } from "./setup.ts";
import { verifyHeadSetupRunner } from "./verify-runner.ts";

let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

const INSTALL = ["sh", "scripts/setup.sh"];
const runner = () => verifyHeadSetupRunner({
  slot: e.slot, project: e.fixture.project, image: e.image, labels: e.t.labels, writablePaths: WRITABLE,
}, "scripts/verify");

test("real clean containers: a head that bumps a missing version gets the log; a failing base is env", async () => {
  const base = await e.withScript("setup", "exit 0\n");
  const head = await e.withScript("setup", "echo 'npm ERR! 404 Not Found - left-pad@99.0.0' >&2\nexit 1\n");
  const sleeps: number[] = [];
  const common = { commands: [INSTALL], setupInfraRetries: 1, runSetup: runner(), redact: (t: string) => t, sleep: async (ms: number) => { sleeps.push(ms); } };

  const agent = await classifySetupFailure({ ...common, baseSha: base, headSha: head });
  assert.equal(agent.class, "agent");
  assert.match(agent.class === "agent" ? agent.findings : "", /404 Not Found - left-pad@99\.0\.0/);
  assert.deepEqual(sleeps, []);

  const env = await classifySetupFailure({ ...common, baseSha: head, headSha: head });
  assert.equal(env.class, "env");
  assert.deepEqual(sleeps, [10_000], "one retry, then the budget is spent");
  assert.match(env.class === "env" ? env.detail : "", /404 Not Found/);
});
