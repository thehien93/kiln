import assert from "node:assert/strict";
import { test } from "node:test";
import { loadProject } from "../contract/index.ts";
import { KIT_DIR, loadGuardrailPaths } from "../guardrails/index.ts";
import { rig as intakeRig } from "../intake/driver-testkit.ts";
import type { PrClient } from "../pr/index.ts";
import { Repo } from "../reconciler/ports-testkit.ts";
import { runRegistry } from "./task-runner.ts";
import { listEngineEvents, readBaseCursor } from "../store/index.ts";
import { lockProjectSlots } from "../scheduler/index.ts";
import { composeParts } from "./parts.ts";
import type { Externals } from "./parts.ts";
import { makeKit } from "./testkit.ts";
import { makeReporter } from "./report.ts";

const YAML = `kiln: 1
id: site
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;
const noPr = new Proxy({}, { get: () => () => { throw new Error("no pull request is needed here"); } }) as PrClient;

async function setup() {
  const r = intakeRig();
  const repo = await new Repo().init();
  await repo.commit("first", { "README.md": "x" });
  const project = loadProject(YAML, { guardrailGlobs: await loadGuardrailPaths(KIT_DIR) });
  const kit = makeKit("site");
  const rep = makeReporter({ store: r.store, project: "site", redact: (t) => t, line: () => undefined });
  let startups = 0;
  const x: Externals = { tracker: r.tracker, prs: noPr, gitDir: repo.dir, fetchBase: async () => undefined, startup: async () => { startups++; }, readiness: r.model, modelName: "claude-test-1", secrets: ["canary-key-0123456789abcdef"] };
  const parts = composeParts({ project, home: r.home, store: r.store, pool: kit.pool, control: runRegistry().control, rep, clock: r.clock.now, env: {}, remoteUrl: "", repo: "" }, x);
  return { r, repo, parts, startups: () => startups, done: async () => { await repo.done(); kit.store.close(); } };
}

test("one tick is one intake pass and one reconciler tick, over the real parts", async () => {
  const s = await setup();
  s.r.tracker.add("42");
  assert.equal(readBaseCursor(s.r.store, "site"), undefined);
  await s.parts.tick();
  assert.equal(s.r.store.getTask("site#42")?.status, "QUEUED", "the intake pass adopted and judged the ticket");
  assert.notEqual(readBaseCursor(s.r.store, "site"), undefined, "the reconciler read the base branch");
  await s.done();
});

test("recover runs the start-up of the loop once per call", async () => {
  const s = await setup();
  await s.parts.recover(lockProjectSlots(s.r.store, "site"));
  assert.equal(s.startups(), 1);
  assert.deepEqual(listEngineEvents(s.r.store, "site", 5).events, []);
  await s.done();
});
