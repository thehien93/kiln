import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { Store, StoreError, withFence } from "../store/index.ts";
import { dispatchNext, reapExpired } from "./claim.ts";
import { SlotCleanupAborted, lockProjectSlots, removeLeftoverSlots } from "./slots.ts";
import { queued, LEASE_MS, T0, makeDeps, manualClock, tempDb } from "./testkit.ts";

const child = join(dirname(fileURLToPath(import.meta.url)), "claim-child.ts");
const db = tempDb("procs");
after(() => db.cleanup());

interface Out { worker: string; claimed: string[] }

/** Start `modes.length` real node processes on one database, release them together, collect what each claimed. */
async function race(path: string, modes: string[], nowMs: number, worker?: string): Promise<Out[]> {
  const procs: ChildProcess[] = [];
  const outs: Promise<Out>[] = [];
  const ready: Promise<void>[] = [];
  modes.forEach((mode, i) => {
    const p = spawn(process.execPath, [child, path, worker ?? `proc-${i}`, String(nowMs), mode], { stdio: ["pipe", "pipe", "inherit"], env: {} });
    procs.push(p);
    let buf = "";
    ready.push(new Promise((res) => p.stdout!.on("data", (d: Buffer) => { buf += d.toString(); if (buf.includes("ready\n")) res(); })));
    outs.push(new Promise((res, rej) => {
      p.on("error", rej);
      p.on("close", (code) => {
        const line = buf.split("\n").find((l) => l.startsWith("{"));
        if (code !== 0 || !line) rej(new Error(`child ${i} exited ${code}: ${buf}`)); else res(JSON.parse(line) as Out);
      });
    }));
  });
  await Promise.all(ready);
  for (const p of procs) p.stdin!.write("go\n");
  return Promise.all(outs);
}

test("six real processes race for one task: exactly one gets it, one task.claimed event, one lease", async () => {
  const path = `${db.dir}/one.sqlite`;
  const s = Store.open(path, { clock: () => new Date(T0) });
  queued(s, { id: "T1", project: "p", maxRuns: 5 });
  const outs = await race(path, Array(6).fill("once"), T0);
  const winners = outs.filter((o) => o.claimed.length > 0);
  assert.equal(winners.length, 1, JSON.stringify(outs));
  assert.deepEqual(winners[0]!.claimed, ["T1"]);
  const t = s.getTask("T1")!;
  assert.deepEqual([t.status, t.leaseOwner, t.fence], ["PREPARING", winners[0]!.worker, 1]);
  assert.equal(s.listEvents("T1").filter((e) => e.type === "task.claimed").length, 1);
  assert.equal(s.listEvents("T1").filter((e) => e.type === "task.transition" && (e.payload as { event: string }).event === "claim").length, 1);
  s.close();
});

test("six processes drain 24 tasks: every task is claimed by exactly one process", async () => {
  const path = `${db.dir}/many.sqlite`;
  const s = Store.open(path, { clock: () => new Date(T0) });
  const ids = Array.from({ length: 24 }, (_, i) => `T${i}`);
  for (const id of ids) queued(s, { id, project: "p", maxRuns: 5 });
  const outs = await race(path, Array(6).fill("drain"), T0);
  const all = outs.flatMap((o) => o.claimed).sort();
  assert.deepEqual(all, [...ids].sort());
  for (const id of ids) assert.equal(s.listEvents(id).filter((e) => e.type === "task.claimed").length, 1, id);
  s.close();
});

test("a worker process that dies holding a task: once its lease ran out the task runs again, with the next token", async () => {
  const path = `${db.dir}/die.sqlite`;
  const s = Store.open(path, { clock: () => new Date(T0) });
  queued(s, { id: "T1", project: "p", maxRuns: 5 });
  const [out] = await race(path, ["die"], T0);
  assert.deepEqual(out!.claimed, ["T1"]);
  const clock = manualClock(T0);
  const s2 = Store.open(path, { clock: clock.now });
  const d = makeDeps(s2);
  assert.equal(dispatchNext(d, "parent").claimed, null, "while the dead worker's lease is live nobody else gets it");
  clock.advance(LEASE_MS + 1);
  reapExpired(d);
  clock.advance(300_000);
  const again = dispatchNext(d, "parent").claimed!;
  assert.deepEqual([again.task.id, again.fence, again.task.leaseOwner], ["T1", 3, "parent"]);
  s.close();
  s2.close();
});

test("slot lock taken over between two real processes: the first engine's cleanup stops before its next destroy and says how many are left", async () => {
  const path = `${db.dir}/lock.sqlite`;
  const mine = Store.open(path, { clock: () => new Date(T0) });
  const lock = lockProjectSlots(mine, "p");
  const gone: string[] = [];
  // the other engine (a real process) runs 11 minutes later by its clock: the lock's 10 minutes are over, so it takes it
  const [out] = await race(path, ["lock"].map(() => "lock"), T0 + 11 * 60_000, "p");
  assert.equal(out!.worker, "p");
  const err = await removeLeftoverSlots({
    store: mine, projectId: "p", lock, live: new Set(), report: () => {},
    list: async () => [{ projectId: "p", slotId: "s0" }, { projectId: "p", slotId: "s1" }] as never,
    destroy: async (_p, id) => { gone.push(id); },
  }).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SlotCleanupAborted);
  assert.deepEqual([gone, err.left, (err.cause as StoreError).code], [[], 2, "LOCK_LOST"]);
  mine.close();
});

test("an old worker (a real process) wakes up after the takeover and writes: refused, nothing written; the new holder's write passes", async () => {
  const path = `${db.dir}/stale.sqlite`;
  const s = Store.open(path, { clock: () => new Date(T0) });
  queued(s, { id: "T1", project: "p", maxRuns: 5 });
  const p = spawn(process.execPath, [child, path, "old", String(T0), "stale"], { stdio: ["pipe", "pipe", "inherit"], env: {} });
  const lines: string[] = [];
  let wake: () => void = () => {};
  p.stdout!.on("data", (d: Buffer) => { for (const l of d.toString().split("\n").filter(Boolean)) { lines.push(l); wake(); } });
  const next = async (): Promise<string> => {
    while (lines.length === 0) await new Promise<void>((r) => { wake = r; setTimeout(r, 3000).unref(); });
    return lines.shift()!;
  };
  assert.equal(await next(), "ready");
  p.stdin!.write("claim\n");
  const first = JSON.parse(await next()) as { claimed: string[]; fence: number };
  assert.deepEqual(first.claimed, ["T1"]);
  // the old worker sleeps; its lease runs out, the task is reaped and a new worker takes it
  const clock = manualClock(T0);
  const s2 = Store.open(path, { clock: clock.now });
  const d = makeDeps(s2);
  clock.advance(LEASE_MS + 1);
  reapExpired(d);
  clock.advance(300_000);
  const fresh = dispatchNext(d, "new").claimed!;
  assert.ok(fresh.fence > first.fence);
  const before = JSON.stringify(s2.listEvents("T1"));
  p.stdin!.write("write\n");
  const out = JSON.parse(await next()) as { result: string };
  assert.equal(out.result, "LEASE_LOST");
  assert.equal(JSON.stringify(s2.listEvents("T1")), before, "the late write left no trace");
  withFence(s2, "T1", fresh.fence, () => s2.appendEvent({ taskId: "T1", type: "agent.note" }));
  s.close();
  s2.close();
});
