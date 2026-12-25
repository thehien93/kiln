import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { classifySetupFailure } from "../recovery/index.ts";
import { ensureVerifyImage } from "../verify/image.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture, FixtureFiles } from "../verify/test-fixture.ts";
import { createSlot, destroySlot } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { appSetupRunner } from "./app-setup-runner.ts";

let t: TestEnv;
let slot: Slot;
let image: string;
let fx: Fixture;

const SERVER = 'import http from "node:http";\nhttp.createServer((q, r) => r.end("ok")).listen(Number(process.env.PORT), "0.0.0.0");\n';
const HEALTH = 'fetch("http://127.0.0.1:" + process.env.PORT + "/").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));\n';
const FILES: FixtureFiles = { "scripts/inst.sh": "exit 0\n", "scripts/gen.sh": "exit 0\n", "scripts/app.mjs": SERVER, "scripts/health.mjs": HEALTH };
const SEQ = [["sh", "scripts/inst.sh"], ["sh", "scripts/gen.sh"], ["node", "scripts/app.mjs"], ["node", "scripts/health.mjs"]] as const;

before(async () => {
  t = await setupTestEnv();
  image = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  slot = await createSlot({ projectId: `t${t.id}`, slotId: t.newSlotId(), mirrorPath: t.mirror, env: {}, allowlist: [], image: t.image, labels: t.labels, ports: { app: 18080 }, slotIndex: 0 });
  fx = await buildFixture(FILES);
}, { timeout: 25 * 60_000 });

after(async () => {
  await destroySlot(slot.projectId, slot.slotId).catch(() => undefined);
  await fx.cleanup();
  await docker(["image", "rm", image], { timeoutMs: 120_000 }).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const runner = () => appSetupRunner({ slot, project: fx.project, image, writablePaths: ["test-results"], healthTimeoutMs: 20_000 });
const verifyLeft = async (): Promise<string> => (await docker(["ps", "-aq", "--filter", `label=kiln.slot=${slot.key}`, "--filter", "label=kiln.verify"], { timeoutMs: 120_000 })).trim()
  + (await docker(["volume", "ls", "-q", "--filter", `label=kiln.slot=${slot.key}`, "--filter", "label=kiln.verify"], { timeoutMs: 120_000 })).trim();

test("the real sequence in clean containers: a healthy app passes, an app that dies on start fails with its output, and nothing is left", async () => {
  const good = await fx.commit();
  assert.deepEqual(await runner()({ sha: good, commands: SEQ }), { passed: true, logTail: "" });
  assert.equal(await verifyLeft(), "");
  const bad = await fx.commit({ "scripts/app.mjs": 'console.error("BOOM-on-start"); process.exit(2);\n' });
  const r = await runner()({ sha: bad, commands: SEQ });
  assert.equal(r.passed, false);
  assert.match(r.logTail, /BOOM-on-start/);
  assert.equal(await verifyLeft(), "");
});

test("classifySetupFailure with the real app runner: a head that breaks the app is the agent's, a base that is broken too is the environment's", async () => {
  const base = await fx.commit();
  const head = await fx.commit({ "scripts/app.mjs": 'console.error("BOOM-head"); process.exit(2);\n' });
  const sleeps: number[] = [];
  const common = { commands: SEQ, setupInfraRetries: 0, runSetup: runner(), redact: (x: string) => x, sleep: async (ms: number) => { sleeps.push(ms); } };
  const agent = await classifySetupFailure({ ...common, baseSha: base, headSha: head });
  assert.equal(agent.class, "agent");
  assert.match(agent.class === "agent" ? agent.findings : "", /BOOM-head/);
  const env = await classifySetupFailure({ ...common, baseSha: head, headSha: head });
  assert.equal(env.class, "env");
  assert.equal(await verifyLeft(), "");
});
