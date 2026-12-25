import assert from "node:assert/strict";
import { test } from "node:test";
import { lockProjectSlots, unlockProjectSlots } from "../scheduler/index.ts";
import type { SlotPool } from "../workspace/index.ts";
import { ownedPool } from "./owned-pool.ts";
import type { PoolOwner } from "./owned-pool.ts";
import { makeKit } from "./testkit.ts";

function spy(): { pool: SlotPool; calls: string[] } {
  const calls: string[] = [];
  const pool: SlotPool = {
    size: 3, slotOf: async () => undefined, holders: () => ["T1"], held: () => new Map(), quarantined: () => [],
    acquire: async (t) => { calls.push(`acquire ${t}`); return { kind: "full", size: 3, quarantined: 0 }; },
    release: async (t) => { calls.push(`release ${t}`); return "released"; },
    retryQuarantined: async (s) => { calls.push(`retry ${s}`); return true; },
    removeIfIdle: async (s) => { calls.push(`removeIfIdle ${s}`); return "removed"; },
  };
  return { pool, calls };
}

// Lesson AN: slot names repeat from engine to engine, so a pool that is no longer ours must not make or remove anything.
test("AN: the pool reaches docker while the project lock is ours, and nothing once it is lost or was never taken", async () => {
  const k = makeKit();
  const { pool, calls } = spy();
  const owner: PoolOwner = { lock: undefined };
  const guarded = ownedPool(pool, k.store, owner);
  await assert.rejects(guarded.acquire("T1"), /project lock is not held/);
  assert.equal(await guarded.release("T1"), "none");
  assert.deepEqual(calls, [], "before the lock is taken nothing is made or removed");

  owner.lock = lockProjectSlots(k.store, "p");
  await guarded.acquire("T1");
  assert.equal(await guarded.release("T1"), "released");
  assert.equal(await guarded.retryQuarantined("s0"), true);
  assert.equal(await guarded.removeIfIdle("s0", () => false), "removed");
  assert.equal(calls.length, 4);

  unlockProjectSlots(k.store, owner.lock);
  lockProjectSlots(k.store, "p"); // another engine now
  const before = calls.length;
  await assert.rejects(guarded.acquire("T2"), /project lock is not held/);
  assert.equal(await guarded.release("T2"), "none");
  assert.equal(await guarded.retryQuarantined("s0"), false);
  assert.equal(await guarded.removeIfIdle("s0", () => false), "busy");
  assert.equal(calls.length, before, "a lost lock reached no docker call");
  assert.deepEqual(guarded.holders(), ["T1"], "reads stay free");
  k.store.close();
});
