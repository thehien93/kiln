import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Slot } from "../workspace/index.ts";
import { lockProjectSlots, unlockProjectSlots } from "../scheduler/index.ts";
import { Store, StoreError } from "../store/index.ts";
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

const poolSlot = { projectId: "krun", slotId: "s1", ports: { app: 3000 }, runner: { name: "r" }, key: "krun.s1" } as unknown as Slot;

async function setup(text: string = PROJECT) {
  const fixture = await buildFixture({ ".kiln/project.yaml": text });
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
  const rt = await openRuntime({ ...s.base, store, slot: poolSlot, write: (fn) => store.transaction(() => fn()) });
  rt.deps.store.appendEvent({ taskId: "krun#1", type: "probe", payload: 1 });
  assert.equal(store.listEvents("krun#1").filter((e) => e.type === "probe").length, 1);
  rt.close();
  assert.equal(store.getTask("krun#1")?.id, "krun#1", "close leaves a borrowed store open");
  store.close();
  await s.fixture.cleanup();
});

test("store, write and slot go together", async () => {
  const s = await setup();
  const store = Store.open(join(s.home.replace(/home$/, ""), "kiln.sqlite"), { clock: () => new Date() });
  // @ts-expect-error the type refuses it: the fence of a scheduler comes with its store and its slot
  await assert.rejects(openRuntime({ ...s.base, store }), /go together/);
  // @ts-expect-error
  await assert.rejects(openRuntime({ ...s.base, write: (fn: () => unknown) => fn() }), /go together/);
  // @ts-expect-error a fence without the slot of the pool would make a slot under a name of its own
  await assert.rejects(openRuntime({ ...s.base, store, write: (fn: () => unknown) => fn() }), /go together/);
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

test("`kiln run` and `kiln start` share the project lock: the second says who holds it, and the lock is free after close", async () => {
  const s = await setup();
  mkdirSync(s.home, { recursive: true });
  const engine = Store.open(join(s.home, "kiln.sqlite"), { clock: () => new Date() });
  const held = lockProjectSlots(engine, "krun");
  await assert.rejects(openRuntime(s.base), /project krun is already run by another engine or `kiln run` \(pid \d+ on /);
  assert.ok(unlockProjectSlots(engine, held));
  const rt = await openRuntime(s.base);
  assert.throws(() => lockProjectSlots(engine, "krun"), (e: unknown) => e instanceof StoreError && e.code === "LOCK_HELD", "`kiln run` holds the project lock while it works");
  rt.close();
  assert.doesNotThrow(() => unlockProjectSlots(engine, lockProjectSlots(engine, "krun")));
  engine.close();
  await s.fixture.cleanup();
});

test("`kiln run` has its slot from a pool of one (named as given, made on first use, given back at the end), not from a name of its own", async () => {
  const s = await setup();
  const calls: string[] = [];
  const given: { ports?: unknown; slotIndex?: number }[] = [];
  const slot = (id: string) => ({ projectId: "krun", slotId: id, runner: { name: "r" }, key: `krun.${id}` }) as unknown as Awaited<ReturnType<NonNullable<NonNullable<Parameters<typeof openRuntime>[0]["slotRunner"]>["create"]>>>;
  const rt = await openRuntime({ ...s.base, slotRunner: { create: async (o) => { given.push({ ports: o.ports, slotIndex: o.slotIndex }); calls.push(`create ${o.slotId}${o.database === true ? " db" : ""}`); return slot(o.slotId); }, destroy: async (_p, id) => { calls.push(`destroy ${id}`); } } });
  try {
    assert.equal(calls.length, 0, "nothing before the workspace needs a slot");
    await rt.deps.workspace.changedFiles().catch(() => undefined); // makes the slot, then fails to run git in a fake container
    assert.deepEqual(calls.filter((c) => c.startsWith("create")), ["create s1"]);
    await rt.deps.workspace.destroy();
    assert.ok(calls.includes("destroy s1"), calls.join(","));
  } finally {
    rt.close();
    await s.fixture.cleanup();
  }
});

test("`kiln run` with a database service: the slot of its pool is made with its database", async () => {
  const s = await setup(PROJECT.replace("workspace: { ports: { app: 3000 } }", "workspace: { ports: { app: 3000 }, services: [postgres] }"));
  const calls: string[] = [];
  const slot = (id: string) => ({ projectId: "krun", slotId: id, runner: { name: "r" }, key: `krun.${id}` }) as unknown as Awaited<ReturnType<NonNullable<NonNullable<Parameters<typeof openRuntime>[0]["slotRunner"]>["create"]>>>;
  const rt = await openRuntime({ ...s.base, slotRunner: { create: async (o) => { calls.push(`create ${o.slotId}${o.database === true ? " db" : ""}`); return slot(o.slotId); }, destroy: async (_p, id) => { calls.push(`destroy ${id}`); } } });
  try {
    assert.equal(calls.length, 0, "nothing before the workspace needs a slot");
    await rt.deps.workspace.changedFiles().catch(() => undefined); // makes the slot, then fails to run git in a fake container
    assert.deepEqual(calls.filter((c) => c.startsWith("create")), ["create s1 db"]);
    await rt.deps.workspace.destroy();
    assert.ok(calls.includes("destroy s1"), calls.join(","));
  } finally {
    rt.close();
    await s.fixture.cleanup();
  }
});

test("a slot id that is not the borrowed slot's is refused: the task never works under another name than the pool's", async () => {
  const s = await setup();
  const store = Store.open(join(s.home.replace(/home$/, ""), "kiln.sqlite"), { clock: () => new Date() });
  store.createTask({ id: "krun#1", project: "krun", maxRuns: 5 });
  await assert.rejects(openRuntime({ ...s.base, store, slot: poolSlot, slotId: "s9", slotIndex: 9, write: (fn) => store.transaction(() => fn()) }), /borrowed slot is s1, the workspace was given slotId s9/);
  store.close();
  await s.fixture.cleanup();
});
