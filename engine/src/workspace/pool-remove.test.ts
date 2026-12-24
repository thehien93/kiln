import assert from "node:assert/strict";
import { test } from "node:test";
import { SlotDestroyError } from "./errors.ts";
import { createSlotPool } from "./pool.ts";
import type { Slot } from "./slot.ts";

const SLOT_OPTS = { image: "x" } as never;
const fakeSlot = (slotId: string): Slot => ({ slotId }) as unknown as Slot;

function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((r) => { open = r; });
  return { wait, open };
}

function make(o: { size?: number; createGate?: Promise<void>; destroyGate?: Promise<void>; failDestroy?: boolean } = {}) {
  const destroyed: string[] = [];
  const reports: string[] = [];
  const pool = createSlotPool({
    projectId: "p", size: o.size ?? 2, slot: SLOT_OPTS, report: (q) => { reports.push(q.slotId); },
    create: async (opts) => { await o.createGate; return fakeSlot(opts.slotId); },
    destroy: async (_p: string, id: string) => { await o.destroyGate; destroyed.push(id); if (o.failDestroy) throw new SlotDestroyError(["network x"]); },
  });
  return { pool, destroyed, reports };
}

test("removeIfIdle: a slot whose holder is not live is removed and its number is free again", async () => {
  const { pool, destroyed } = make();
  await pool.acquire("T1");
  assert.deepEqual([...pool.held()], [["s0", "T1"]]);
  assert.equal(await pool.removeIfIdle("s0", () => false), "removed");
  assert.deepEqual(destroyed, ["s0"]);
  assert.deepEqual([...pool.held()], []);
  const again = await pool.acquire("T2");
  assert.ok(again.kind === "acquired" && again.slot.slotId === "s0");
});

test("removeIfIdle: a live holder, an unknown slot and a create in flight are not removed", async () => {
  const g = gate();
  const { pool, destroyed } = make({ createGate: g.wait });
  const mid = pool.acquire("T1");
  assert.equal(await pool.removeIfIdle("s0", () => false), "busy", "the create is in flight even when the holder is not live");
  g.open();
  await mid;
  assert.equal(await pool.removeIfIdle("s0", () => true), "busy");
  assert.equal(await pool.removeIfIdle("s9", () => false), "unknown");
  assert.deepEqual(destroyed, []);
});

test("acquire during the removal: the number stays taken until the destroy is done, so it is never handed out twice", async () => {
  const g = gate();
  const { pool, destroyed } = make({ size: 1, destroyGate: g.wait });
  await pool.acquire("T1");
  const removing = pool.removeIfIdle("s0", () => false);
  const during = await pool.acquire("T2");
  assert.equal(during.kind, "full", "a waiter gets `full` and waits, it is not charged");
  assert.deepEqual([...pool.held()], [], "marked as being removed");
  g.open();
  assert.equal(await removing, "removed");
  assert.deepEqual(destroyed, ["s0"]);
  const waiter = await pool.acquire("T2");
  assert.ok(waiter.kind === "acquired" && waiter.slot.slotId === "s0", "the waiter gets it once the removal is over");
});

test("removal during an acquire: the task that is creating its slot keeps it, and a release of the removed holder finds nothing", async () => {
  const g = gate();
  const { pool, destroyed } = make({ createGate: g.wait });
  const mid = pool.acquire("T1");
  assert.equal(await pool.removeIfIdle("s0", () => false), "busy");
  g.open();
  const got = await mid;
  assert.ok(got.kind === "acquired");
  assert.deepEqual(destroyed, []);
  const { pool: p2 } = make();
  await p2.acquire("T1");
  assert.equal(await p2.removeIfIdle("s0", () => false), "removed");
  assert.equal(await p2.release("T1"), "none", "no second destroy");
});

test("two removals of one slot at the same time: one destroys, the other finds it unknown", async () => {
  const g = gate();
  const { pool, destroyed } = make({ destroyGate: g.wait });
  await pool.acquire("T1");
  const a = pool.removeIfIdle("s0", () => false);
  const b = pool.removeIfIdle("s0", () => false);
  g.open();
  assert.deepEqual([await a, await b], ["removed", "unknown"]);
  assert.deepEqual(destroyed, ["s0"]);
});

test("a destroy that fails: the slot is quarantined and reported, its number stays out of use", async () => {
  const { pool, reports } = make({ size: 1, failDestroy: true });
  await pool.acquire("T1");
  assert.equal(await pool.removeIfIdle("s0", () => false), "quarantined");
  assert.deepEqual(reports, ["s0"]);
  assert.deepEqual(pool.quarantined().map((q) => q.slotId), ["s0"]);
  assert.equal((await pool.acquire("T2")).kind, "full");
});
