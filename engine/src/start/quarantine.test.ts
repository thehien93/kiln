import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fencedStore } from "../run/fenced-store.ts";
import { assertNotQuarantined, markQuarantined } from "../run/slot-quarantine.ts";
import { createManagedPool } from "../scheduler/index.ts";
import { Store } from "../store/index.ts";
import { SlotDestroyError } from "../workspace/index.ts";
import { fakeSlot } from "./testkit.ts";

const open = (): Store => Store.open(join(mkdtempSync(join(tmpdir(), "kiln-q-")), "k.sqlite"), { clock: () => new Date("2026-12-25T10:00:00Z") });
const pool = (store: Store, destroy: () => Promise<void> = async () => undefined) =>
  createManagedPool({ store, projectId: "p", size: 3, slot: {} as never, report: () => undefined, create: fakeSlot, destroy });

test("one quarantine list: a slot that `kiln run` quarantined is seen by the scheduler's pool, and its number is not handed out", async () => {
  const store = open();
  markQuarantined(fencedStore(store, (fn) => fn()), { projectId: "p", slotId: "s1", slotIndex: 1, taskId: "p#1", reason: "docker rm failed", at: new Date() });
  const p = pool(store);
  assert.deepEqual(p.quarantined().map((q) => q.slotId), ["s1"]);
  const got = [await p.acquire("p#a"), await p.acquire("p#b")];
  assert.deepEqual(got.map((g) => (g.kind === "acquired" ? g.slot.slotId : g.kind)), ["s0", "s2"]);
  assert.equal((await p.acquire("p#c")).kind, "full");
  store.close();
});

test("and the other way round: a slot that the pool quarantined is refused by `kiln run`", async () => {
  const store = open();
  const p = pool(store, async () => { throw new SlotDestroyError(["container abc"]); });
  const a = await p.acquire("p#a");
  assert.equal(a.kind, "acquired");
  assert.equal(await p.release("p#a"), "quarantined");
  assert.throws(() => assertNotQuarantined(store, "p", "s0"), /in quarantine/);
  assert.doesNotThrow(() => assertNotQuarantined(store, "p", "s1"));
  store.close();
});

test("two workers never get the same slot number, and the numbers are the pool's, not 0 for everyone", async () => {
  const store = open();
  const p = pool(store);
  const got = await Promise.all(["p#a", "p#b", "p#c"].map((t) => p.acquire(t)));
  assert.deepEqual(got.map((g) => (g.kind === "acquired" ? g.slot.slotId : "?")).sort(), ["s0", "s1", "s2"]);
  store.close();
});
