import assert from "node:assert/strict";
import { test } from "node:test";
import { createSlotPool, SlotCreateError, SlotDestroyError } from "../../src/workspace/index.ts";
import type { Quarantine, Slot, SlotOptions } from "../../src/workspace/index.ts";

interface Fake {
  created: SlotOptions[];
  destroyed: string[];
  reports: Quarantine[];
  failDestroy: Set<string>;
  failCreate: "none" | "clean" | "dirty";
  reportThrows: boolean;
}

function setup(size = 3, withPorts = true): { pool: ReturnType<typeof createSlotPool>; f: Fake } {
  const f: Fake = { created: [], destroyed: [], reports: [], failDestroy: new Set(), failCreate: "none", reportThrows: false };
  const pool = createSlotPool({
    projectId: "p1", size, now: () => new Date("2026-12-23T00:00:00Z"),
    slot: { mirrorPath: "/m.git", env: {}, allowlist: [], ...(withPorts ? { ports: { app: 3000 } } : {}) },
    report: (q) => { f.reports.push(q); if (f.reportThrows) throw new Error("pager down"); },
    create: async (o) => {
      f.created.push(o);
      if (f.failCreate !== "none") throw new SlotCreateError("boom", f.failCreate === "dirty");
      return { projectId: o.projectId, slotId: o.slotId, key: `${o.projectId}.${o.slotId}` } as unknown as Slot;
    },
    destroy: async (_p, id) => {
      f.destroyed.push(id);
      if (f.failDestroy.has(id)) throw new SlotDestroyError(["network n1", "volume v1"]);
    },
  });
  return { pool, f };
}

test("slots are numbered from 0, each task gets its own, and the slot number is its port offset", async () => {
  const { pool, f } = setup();
  const a = await pool.acquire("t1");
  const b = await pool.acquire("t2");
  assert.deepEqual([a.slotId, b.slotId], ["s0", "s1"]);
  assert.deepEqual(f.created.map((o) => o.slotIndex), [0, 1]);
  assert.deepEqual(pool.holders(), ["t1", "t2"]);
});

test("concurrent acquires get different slots; a task cannot hold two", async () => {
  const { pool } = setup(4);
  const got = await Promise.all(["a", "b", "c", "d"].map((t) => pool.acquire(t)));
  assert.equal(new Set(got.map((s) => s.slotId)).size, 4);
  await assert.rejects(pool.acquire("a"), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
});

test("a full pool says SLOT_POOL_FULL and creates nothing", async () => {
  const { pool, f } = setup(2);
  await pool.acquire("a");
  await pool.acquire("b");
  await assert.rejects(pool.acquire("c"), (e: Error) => (e as { code?: string }).code === "SLOT_POOL_FULL");
  assert.equal(f.created.length, 2);
});

test("release destroys the slot and the number comes back; the next task gets a new slot of the same name", async () => {
  const { pool, f } = setup(2);
  await pool.acquire("a");
  await pool.acquire("b");
  assert.equal(await pool.release("a"), "released");
  assert.deepEqual(f.destroyed, ["s0"]);
  const c = await pool.acquire("c");
  assert.equal(c.slotId, "s0");
  assert.equal(f.created.length, 3, "created again, not reused");
  assert.equal(await pool.release("nobody"), "none");
  assert.equal(await pool.release("a"), "none", "a second release does not destroy again");
  assert.deepEqual(f.destroyed, ["s0"]);
});

test("a slot whose removal fails is quarantined, reported with what is left, and not handed out again", async () => {
  const { pool, f } = setup(2);
  await pool.acquire("a");
  f.failDestroy.add("s0");
  assert.equal(await pool.release("a"), "quarantined");
  assert.equal(f.reports.length, 1);
  assert.deepEqual(f.reports[0], {
    projectId: "p1", slotId: "s0", slotIndex: 0, taskId: "a", leftover: ["network n1", "volume v1"],
    error: "slot resources left after destroy: network n1, volume v1", at: "2026-12-23T00:00:00.000Z",
  });
  assert.deepEqual(pool.quarantined().map((q) => q.slotId), ["s0"]);
  const b = await pool.acquire("b");
  assert.equal(b.slotId, "s1", "the quarantined number is skipped");
  await assert.rejects(pool.acquire("c"), (e: Error) => (e as { code?: string }).code === "SLOT_POOL_FULL");
});

test("any failure of the removal quarantines, not only leftovers", async () => {
  const { pool, f } = setup(1);
  await pool.acquire("a");
  const p2 = createSlotPool({
    projectId: "p1", size: 1, slot: { mirrorPath: "/m", env: {}, allowlist: [] },
    report: (q) => { f.reports.push(q); },
    create: async (o) => ({ slotId: o.slotId }) as unknown as Slot,
    destroy: async () => { throw new Error("docker unavailable"); },
  });
  await p2.acquire("x");
  assert.equal(await p2.release("x"), "quarantined");
  assert.match(f.reports[0]?.error ?? "", /docker unavailable/);
  assert.deepEqual(f.reports[0]?.leftover, []);
});

test("the report failing does not lose the quarantine, and is not swallowed", async () => {
  const { pool, f } = setup(1);
  await pool.acquire("a");
  f.failDestroy.add("s0");
  f.reportThrows = true;
  await assert.rejects(pool.release("a"), /pager down/);
  assert.equal(pool.quarantined().length, 1);
});

test("retryQuarantined frees the slot once the removal works, and keeps it quarantined while it fails", async () => {
  const { pool, f } = setup(1);
  await pool.acquire("a");
  f.failDestroy.add("s0");
  await pool.release("a");
  assert.equal(await pool.retryQuarantined("s0"), false);
  assert.equal(pool.quarantined().length, 1);
  assert.equal(f.reports.length, 1, "a failed retry does not report again");
  f.failDestroy.clear();
  assert.equal(await pool.retryQuarantined("s0"), true);
  assert.deepEqual(pool.quarantined(), []);
  assert.equal((await pool.acquire("b")).slotId, "s0");
  await assert.rejects(pool.retryQuarantined("s0"), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
});

test("a create that failed and was cleaned frees the number; one that could not be cleaned is quarantined and reported", async () => {
  const { pool, f } = setup(2);
  f.failCreate = "clean";
  await assert.rejects(pool.acquire("a"), (e: Error) => (e as { code?: string }).code === "SLOT_CREATE_FAILED");
  assert.equal(pool.quarantined().length, 0);
  assert.deepEqual(pool.holders(), []);
  f.failCreate = "dirty";
  await assert.rejects(pool.acquire("a"), (e: Error) => (e as { code?: string }).code === "SLOT_CREATE_FAILED");
  assert.deepEqual(pool.quarantined().map((q) => q.slotId), ["s0"]);
  assert.equal(f.reports.length, 1);
  f.failCreate = "none";
  assert.equal((await pool.acquire("a")).slotId, "s1");
});

test("without ports there is no slot index in the options; a bad size is refused", () => {
  assert.throws(() => setup(0), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
  assert.throws(() => setup(65), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
  assert.throws(() => setup(1.5), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
});

test("without ports the slots are still created, with no slotIndex", async () => {
  const { pool, f } = setup(2, false);
  await pool.acquire("a");
  assert.equal(f.created[0]?.slotIndex, undefined);
});
