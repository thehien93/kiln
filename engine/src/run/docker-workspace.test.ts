import assert from "node:assert/strict";
import { test } from "node:test";
import type { Slot } from "../workspace/index.ts";
import { dockerWorkspace } from "./docker-workspace.ts";
import { makeEnv, PASS } from "./test-kit.ts";

/** The slot is gone at engine start (recoverCrashedRuns destroyed it): whatever method runs first must make it. */
async function setup() {
  const e = await makeEnv({ steps: 1 });
  const calls: string[] = [];
  const slot = { projectId: "proj", slotId: "s1", runner: { name: "r" }, key: "proj.s1" } as unknown as Slot;
  const ws = dockerWorkspace({
    cfg: e.deps.cfg, git: e.git, store: e.store, tmpDir: e.deps.tmpDir, clock: e.deps.clock, baseReader: e.deps.baseReader, slotId: "s1", slotEnv: {}, allowlist: [],
    api: {
      destroySlot: async () => void calls.push("destroy"),
      createSlot: async () => { calls.push("create"); return slot; },
      verifyHead: async (o) => { calls.push(`verify:${o.slot === slot}`); return PASS; },
    },
  });
  return { e, calls, ws };
}

test("verify as the first call after a restart makes the slot instead of failing", async () => {
  const { e, calls, ws } = await setup();
  await ws.verify("a".repeat(40), "vtest-0001");
  assert.deepEqual(calls, ["destroy", "create", "verify:true"]);
  await ws.verify("b".repeat(40), "vtest-0002");
  assert.deepEqual(calls.slice(3), ["verify:true"], "the slot is made once");
  await ws.destroy();
  assert.equal(calls.at(-1), "destroy");
  e.close();
});

test("destroy with no slot made does nothing, and the next call makes one again", async () => {
  const { e, calls, ws } = await setup();
  await ws.destroy();
  assert.deepEqual(calls, []);
  await ws.verify("a".repeat(40), "vtest-0003");
  assert.deepEqual(calls, ["destroy", "create", "verify:true"]);
  e.close();
});
