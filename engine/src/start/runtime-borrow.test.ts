import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store, StoreError, withFence } from "../store/index.ts";
import { openRuntime } from "../run/runtime.ts";
import { buildFixture } from "../verify/test-fixture.ts";

const PROJECT = `kiln: 1
id: krun
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: codex, model: gpt-5.1-codex }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;
const ENV = { ANTHROPIC_API_KEY: "k-0123456789", OPENAI_API_KEY: "k-9876543210" };

async function setup() {
  const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT });
  const dir = mkdtempSync(join(tmpdir(), "kiln-borrow-"));
  const taskFile = join(dir, "task.yaml");
  writeFileSync(taskFile, `task_id: "krun#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`);
  const home = join(dir, "home");
  return { fixture, taskFile, home, base: { taskFile, repo: fixture.project.engineGit, baseBranch: "main", home, env: ENV, codexPricing: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 } } };
}

test("a scheduler's write and the loop's writes use one connection: a write inside the fence works and the borrowed store stays open", async () => {
  const s = await setup();
  const store = Store.open(join(s.home.replace(/home$/, ""), "kiln.sqlite"), { clock: () => new Date() });
  store.createTask({ id: "krun#1", project: "krun", maxRuns: 5 });
  let fenceCalls = 0;
  const write = <T>(fn: () => T): T => { fenceCalls++; return withFence(store, "krun#1", 0, fn) ; };
  const rt = await openRuntime({ ...s.base, store, write: (fn) => store.transaction(() => fn()) });
  rt.deps.store.appendEvent({ taskId: "krun#1", type: "probe", payload: 1 });
  assert.equal(store.listEvents("krun#1").filter((e) => e.type === "probe").length, 1);
  rt.close();
  assert.equal(store.getTask("krun#1")?.id, "krun#1", "close leaves a borrowed store open");
  assert.equal(fenceCalls, 0);
  store.close();
  await s.fixture.cleanup();
});

test("store and write go together", async () => {
  const s = await setup();
  const store = Store.open(join(s.home.replace(/home$/, ""), "kiln.sqlite"), { clock: () => new Date() });
  await assert.rejects(openRuntime({ ...s.base, store }), /go together/);
  await assert.rejects(openRuntime({ ...s.base, write: (fn) => fn() }), /go together/);
  store.close();
  await s.fixture.cleanup();
});

test("a write on a second connection inside the fence of the first is refused (why the store is borrowed)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-two-"));
  const a = Store.open(join(dir, "k.sqlite"), { clock: () => new Date(), busyTimeoutMs: 50 });
  const b = Store.open(join(dir, "k.sqlite"), { clock: () => new Date(), busyTimeoutMs: 50 });
  a.createTask({ id: "p#1", project: "p", maxRuns: 1 });
  assert.throws(() => a.transaction(() => b.appendEvent({ taskId: "p#1", type: "x" })), (e: unknown) => e instanceof StoreError);
  a.close(); b.close();
});
