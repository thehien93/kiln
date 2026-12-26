import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readJournal, storeHandoff } from "../dossier/index.ts";
import { TASK_ID, handoff, makeDossier } from "../dossier/fixtures.ts";
import { loadProject } from "../contract/index.ts";
import { KIT_DIR, loadGuardrailPaths } from "../guardrails/index.ts";
import { rig as intakeRig } from "../intake/driver-testkit.ts";
import type { PrClient } from "../pr/index.ts";
import { Repo } from "../reconciler/ports-testkit.ts";
import { runRegistry } from "./task-runner.ts";
import { StoreError, listEngineEvents, readBaseCursor } from "../store/index.ts";
import { GithubError } from "../doctor/github.ts";
import { lockProjectSlots, unlockProjectSlots } from "../scheduler/index.ts";
import { composeParts, redactorOf } from "./parts.ts";
import type { Externals } from "./parts.ts";
import { makeKit } from "./testkit.ts";
import { makeReporter } from "./report.ts";

const yamlOf = (id: string): string => `kiln: 1
id: ${id}
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;
const noPr = new Proxy({}, { get: () => () => { throw new Error("no pull request is needed here"); } }) as PrClient;

async function setup(id = "site", home?: string) {
  const r = intakeRig({ project: id }, {}, undefined, home);
  const repo = await new Repo().init();
  await repo.commit("first", { "README.md": "x" });
  const project = loadProject(yamlOf(id), { guardrailGlobs: await loadGuardrailPaths(KIT_DIR) });
  const kit = makeKit(id);
  const rep = makeReporter({ store: r.store, project: id, redact: (t) => t, line: () => undefined });
  let startups = 0;
  const x: Externals = { tracker: r.tracker, prs: noPr, gitDir: repo.dir, fetchBase: async () => undefined, baseSha: async () => "0".repeat(40), startup: async () => { startups++; }, readiness: r.model, modelName: "claude-test-1", engineLogin: "kiln-app[bot]", secrets: ["canary-key-0123456789abcdef"] };
  const parts = composeParts({ project, home: r.home, store: r.store, pool: kit.pool, control: runRegistry().control, rep, clock: r.clock.now, env: {}, remoteUrl: "", repo: "", fetch }, x);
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

test("recover writes again the journal lines that a crash between a handoff and its journal lost, before the loop starts", async () => {
  const { home, dossier } = makeDossier();
  const s = await setup("wedding-invite", home);
  s.r.store.createTask({ id: TASK_ID, project: "wedding-invite", maxRuns: 3 });
  storeHandoff(dossier, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  writeFileSync(join(dossier.root, "handoffs", "002-implement.json"), JSON.stringify(handoff("r-2"))); // stored, journal write lost
  assert.ok(!readJournal(dossier).entries.some((e) => e.handoff === 2));
  await s.parts.recover(lockProjectSlots(s.r.store, "wedding-invite"));
  assert.ok(readJournal(dossier).entries.some((e) => e.kind === "handoff" && e.handoff === 2), "the lost line is back");
  assert.ok(listEngineEvents(s.r.store, "wedding-invite", 5).events.some((e) => e.kind === "journal.healed"));
  await s.done();
});

test("AN: recover heals nothing and runs no startup when the project lock was lost (someone else owns the project now)", async () => {
  const { home, dossier } = makeDossier();
  const s = await setup("wedding-invite", home);
  s.r.store.createTask({ id: TASK_ID, project: "wedding-invite", maxRuns: 3 });
  storeHandoff(dossier, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  writeFileSync(join(dossier.root, "handoffs", "002-implement.json"), JSON.stringify(handoff("r-2")));
  const mine = lockProjectSlots(s.r.store, "wedding-invite");
  unlockProjectSlots(s.r.store, mine);
  lockProjectSlots(s.r.store, "wedding-invite"); // another owner takes the project
  await assert.rejects(s.parts.recover(mine), (e: unknown) => e instanceof StoreError && e.code === "LOCK_LOST");
  assert.ok(!readJournal(dossier).entries.some((e) => e.handoff === 2), "a journal of a project that is not ours was not written");
  assert.equal(s.startups(), 0);
  await s.done();
});

test("the redaction of the engine masks a secret in its base64 forms and cut, not only its exact value", () => {
  const secret = "canary-key-0123456789abcdef";
  const mask = redactorOf([secret]);
  for (const form of [secret, Buffer.from(secret).toString("base64"), Buffer.from(`x${secret}`).toString("base64"), secret.slice(0, 18)]) {
    assert.ok(!mask(`failed: ${form} end`).includes(form), form);
  }
  assert.equal(mask("nothing secret"), "nothing secret");
});

test("a rate-limited GitHub in the intake does not skip the reconciler of the same tick: the limit is reported and the base branch is still read", async () => {
  const s = await setup();
  s.r.tracker.listReady = async () => { throw new GithubError("RATE_LIMITED", "GitHub asked to wait", false, 123); };
  await s.parts.tick();
  assert.notEqual(readBaseCursor(s.r.store, "site"), undefined, "the reconciler read the base branch in the same tick");
  assert.ok(listEngineEvents(s.r.store, "site", 10).events.some((e) => e.kind === "intake.list-failed"), "the held-back intake is told");
  await s.done();
});
