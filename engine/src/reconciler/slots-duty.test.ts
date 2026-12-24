import assert from "node:assert/strict";
import { test } from "node:test";
import { acquireOrWait, newSlotMemory } from "./slots-duty.ts";
import { rig } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const slotLog = (r: Rig) => r.log.filter((l) => l.startsWith("destroy") || l.startsWith("retry"));

test("a slot with no holder is destroyed; a slot held by a task that holds slots is kept", async () => {
  const r = rig();
  r.task("proj#1", "RUNNING");
  r.state.slots = ["s0", "s1"];
  r.state.holders = new Map([["s0", "proj#1"]]);
  await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), ["destroy s1"]);
  assert.deepEqual(r.state.slots, ["s0"]);
  r.cleanup();
});

test("a slot whose task left the slot states (PR_OPEN, CANCELLED, unknown) has no holder", async () => {
  const r = rig();
  r.task("proj#1", "PR_OPEN");
  r.state.slots = ["s0", "s1"];
  r.state.holders = new Map([["s0", "proj#1"], ["s1", "ghost#9"]]);
  await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), ["destroy s0", "destroy s1"]);
  r.cleanup();
});

test("grace time: not destroyed at first sight; destroyed when still without holder after the grace; kept when a holder appears", async () => {
  const r = rig({ orphanGraceMs: 60_000 });
  const mem = newSlotMemory();
  r.task("proj#1", "RUNNING");
  r.state.slots = ["s0", "s1"];
  await reconcileTick(r.deps, mem);
  assert.deepEqual(slotLog(r), []);
  r.clock.advance(59_999);
  await reconcileTick(r.deps, mem);
  assert.deepEqual(slotLog(r), [], "just under the grace");
  r.state.holders = new Map([["s0", "proj#1"]]);
  r.clock.advance(2);
  await reconcileTick(r.deps, mem);
  assert.deepEqual(slotLog(r), ["destroy s1"], "s0 got a holder in time, s1 did not");
  r.cleanup();
});

test("a holder that has no slot id yet (a create in flight) stops every destroy of this tick", async () => {
  const r = rig();
  r.state.slots = ["s0"];
  r.state.unattributed = 1;
  await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), []);
  r.state.unattributed = 0;
  await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), ["destroy s0"]);
  r.cleanup();
});

test("a failed destroy is quarantined in storage and a person is told once; later ticks neither destroy nor tell again", async () => {
  const r = rig();
  r.state.slots = ["s0"];
  r.state.destroyFails = true;
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), ["destroy s0"]);
  assert.equal(r.state.notified.length, 1);
  assert.deepEqual(r.quarantine.list().map((q) => [q.slotId, q.error, q.leftover, q.reportedAt !== null]), [["s0", "busy", ["network x"], true]]);
  r.cleanup();
});

test("a quarantine that was written and not reported (crash between) is reported by the next tick, from storage alone", async () => {
  const r = rig();
  r.state.slots = ["s0"];
  r.quarantine.add({ slotId: "s0", taskId: null, leftover: [], error: "busy", at: "t", reportedAt: null, clearedAt: null, retriedAt: null });
  await reconcileTick(r.deps, newSlotMemory()); // a new memory: the engine restarted
  assert.equal(r.state.notified.length, 1);
  assert.deepEqual(slotLog(r), [], "a quarantined slot is not destroyed again");
  await reconcileTick(r.deps, newSlotMemory());
  assert.equal(r.state.notified.length, 1);
  r.cleanup();
});

test("retry only after a person cleared the cause; a failed retry is recorded, not reported, and waits for the next clearance", async () => {
  const r = rig();
  r.state.slots = ["s0"];
  r.quarantine.add({ slotId: "s0", taskId: null, leftover: [], error: "busy", at: "t", reportedAt: "t", clearedAt: null, retriedAt: null });
  await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), [], "not cleared: no retry");
  r.clock.advance(1000);
  r.quarantine.clear("s0", r.clock.now().toISOString());
  r.state.retryOk = false;
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), ["retry s0"], "one retry for one clearance");
  assert.equal(r.state.notified.length, 0, "a failed retry does not report");
  assert.equal(r.quarantine.list().length, 1);
  r.clock.advance(1000);
  r.quarantine.clear("s0", r.clock.now().toISOString());
  r.state.retryOk = true;
  await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), ["retry s0", "retry s0"]);
  assert.equal(r.quarantine.list().length, 0);
  r.cleanup();
});

test("when docker cannot be listed nothing is destroyed", async () => {
  const r = rig();
  r.state.slots = ["s0"];
  r.state.listFails = true;
  const rep = await reconcileTick(r.deps);
  assert.deepEqual(slotLog(r), []);
  assert.ok(rep.findings.some((f) => f.phase === "slots" && f.code === "unknown-evidence"));
  r.cleanup();
});

test("a full pool is a wait: no event, no counter, no transition; a failed create is infra + 1", async () => {
  const r = rig();
  const t = r.task("proj#1", "PREPARING");
  const before = r.snapshot();
  const out = await acquireOrWait(r.store, t, r.deps.limits, (x) => x, async () => ({ kind: "full" as const, size: 2, quarantined: 1 }));
  assert.deepEqual(out, { kind: "waiting", size: 2, quarantined: 1 });
  assert.equal(r.snapshot(), before);
  assert.equal(r.store.getTask("proj#1")?.infra, t.infra);
  await assert.rejects(acquireOrWait(r.store, t, r.deps.limits, (x) => x, async () => { throw new Error("docker create failed"); }), /docker create failed/);
  assert.equal(r.store.getTask("proj#1")?.infra, t.infra + 1);
  assert.equal(r.store.getTask("proj#1")?.status, "PREPARING");
  const ok = await acquireOrWait(r.store, r.store.getTask("proj#1")!, r.deps.limits, (x) => x, async () => ({ kind: "acquired" as const, slot: "S" }));
  assert.deepEqual(ok, { kind: "acquired", slot: "S" });
  r.cleanup();
});

test("a task that claims the slot between the snapshot and the destroy keeps it: the holders are read again under the slot lock", async () => {
  const r = rig();
  r.task("proj#1", "RUNNING");
  r.state.slots = ["s0"];
  r.state.holders = new Map();
  const inner = r.deps.slots;
  const claimed: string[] = [];
  const deps = { ...r.deps, slots: { ...inner, guard: async <T>(fn: () => Promise<T>) => {
    r.state.holders = new Map([["s0", "proj#1"]]); // the claim lands after the snapshot, before the lock is ours
    claimed.push("claim");
    return fn();
  } } };
  await reconcileTick(deps);
  assert.deepEqual(claimed, ["claim"]);
  assert.deepEqual(slotLog(r), [], "not destroyed");
  assert.deepEqual(r.state.slots, ["s0"]);
  assert.equal(r.quarantine.list().length, 0);
  r.cleanup();
});

test("the slot lock is held while the destroy runs, and a lock that cannot be taken means not now", async () => {
  const r = rig();
  r.state.slots = ["s0"];
  let inside = false;
  const seen: boolean[] = [];
  const base = r.deps.slots;
  const port = { ...base.port, destroy: async (id: string) => { seen.push(inside); return base.port.destroy(id); } };
  await reconcileTick({ ...r.deps, slots: { ...base, port, guard: async <T>(fn: () => Promise<T>) => { inside = true; try { return await fn(); } finally { inside = false; } } } });
  assert.deepEqual(seen, [true]);
  const r2 = rig();
  r2.state.slots = ["s0"];
  const rep = await reconcileTick({ ...r2.deps, slots: { ...r2.deps.slots, guard: async () => { throw new Error("LOCK_HELD"); } } });
  assert.deepEqual(slotLog(r2), []);
  assert.ok(rep.findings.some((f) => f.phase === "slots" && f.code === "unknown-evidence"));
  r.cleanup();
  r2.cleanup();
});
