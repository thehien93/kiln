import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lockProjectSlots } from "../scheduler/index.ts";
import { Store, StoreError } from "../store/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import { keepLocks } from "./lock-keeper.ts";
import { openRuntime } from "./runtime.ts";
import type { RuntimeBase } from "./runtime.ts";

const MIN = 60_000;
const PROJECT = `kiln: 1
id: krun
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function clockAt() {
  let t = Date.parse("2026-12-25T00:00:00Z");
  return { now: () => new Date(t), advance: (ms: number) => { t += ms; } };
}

async function setup(files: Record<string, string> = {}) {
  const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT, ...files });
  const dir = mkdtempSync(join(tmpdir(), "kiln-keep-"));
  const taskFile = join(dir, "task.yaml");
  writeFileSync(taskFile, `task_id: "krun#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const clock = clockAt();
  const other = Store.open(join(home, "kiln.sqlite"), { clock: clock.now });
  other.createTask({ id: "krun#1", project: "krun", maxRuns: 5 });
  const open = (extra: Partial<RuntimeBase> = {}) => openRuntime({ taskFile, repo: fixture.project.engineGit, baseBranch: "main", home, env: { ANTHROPIC_API_KEY: "k-0123456789" }, clock: clock.now, lockRenewMs: 15, ...extra });
  return { clock, other, open, cleanup: async () => { other.close(); await fixture.cleanup(); } };
}
const held = (s: { other: Store }): boolean => { try { s.other.releaseTaskLock(lockProjectSlots(s.other, "krun").lock); return false; } catch (e) { return e instanceof StoreError && e.code === "LOCK_HELD"; } };

test("kiln run keeps the project lock for hours with no write: held after 11 minutes and after 3 hours", async () => {
  const s = await setup();
  const rt = await s.open();
  try {
    for (let i = 1; i <= 20; i++) { // 20 steps of 9 minutes: 3 hours, each shorter than the lock's life
      s.clock.advance(9 * MIN);
      await sleep(40);
      if (i === 2) assert.ok(held(s), "held after 18 minutes");
    }
    assert.ok(held(s), "held after 3 hours");
  } finally {
    rt.close();
    await s.cleanup();
  }
});

test("a run that lost the project lock stops: no more writes and no more spawns", async () => {
  const s = await setup();
  const rt = await s.open();
  try {
    assert.equal(rt.deps.activeSwitch(), undefined);
    s.clock.advance(11 * MIN); // the lock expired and, in the same tick (before the timer), another engine takes it
    const taken = lockProjectSlots(s.other, "krun");
    await sleep(60);
    assert.match(rt.deps.activeSwitch()?.name ?? "", /lock-lost/, "the loop sees a switch: nothing is spent any more");
    assert.throws(() => rt.deps.store.appendEvent({ taskId: "krun#1", type: "probe" }), (e: unknown) => e instanceof StoreError && e.code === "LOCK_LOST");
    assert.equal(s.other.listEvents("krun#1").filter((e) => e.type === "probe").length, 0);
    s.other.releaseTaskLock(taken.lock);
  } finally {
    rt.close();
    await s.cleanup();
  }
});

test("keepLocks: a lost lock is reported once, the timer is stopped, and stop() is safe to repeat", async () => {
  const clock = clockAt();
  const dir = mkdtempSync(join(tmpdir(), "kiln-keep-"));
  const a = Store.open(join(dir, "k.sqlite"), { clock: clock.now });
  const b = Store.open(join(dir, "k.sqlite"), { clock: clock.now });
  const mine = a.acquireTaskLock("x");
  const lost: StoreError[] = [];
  const stop = keepLocks({ store: a, locks: [mine], everyMs: 10, onLost: (e) => lost.push(e) });
  clock.advance(11 * MIN);
  b.acquireTaskLock("x");
  await sleep(60);
  assert.equal(lost.length, 1, "reported once, not on every tick");
  stop();
  stop();
  assert.throws(() => keepLocks({ store: a, locks: [mine], everyMs: a.lockTtlMs, onLost: () => undefined }), RangeError);
  a.close(); b.close();
});

test("after close the renewal is stopped: no tick, no output, with the clock moved", async () => {
  const s = await setup();
  const rt = await s.open();
  const written: string[] = [];
  const real = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    rt.close();
    s.clock.advance(11 * MIN);
    await sleep(100);
  } finally {
    process.stderr.write = real;
  }
  assert.deepEqual(written, [], "a stopped timer prints nothing");
  assert.ok(!held(s), "and the project is free after close");
  await s.cleanup();
});

test("an error after the locks were taken stops the renewal and frees both locks: the project can be taken again at once", async () => {
  const s = await setup({ ".kiln/secret-allow.json": "{ not json" }); // read after the locks are taken
  await assert.rejects(s.open(), SyntaxError);
  const again = lockProjectSlots(s.other, "krun");
  s.other.releaseTaskLock(again.lock);
  assert.doesNotThrow(() => s.other.releaseTaskLock(s.other.acquireTaskLock("run:krun#1")), "the task lock is free too");
  await s.cleanup();
});
