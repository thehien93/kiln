import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { Store } from "../store/index.ts";
import { dispatchNext, reapExpired } from "./claim.ts";
import { queued, LEASE_MS, T0, makeDeps, manualClock, tempDb } from "./testkit.ts";

const child = join(dirname(fileURLToPath(import.meta.url)), "claim-child.ts");
const db = tempDb("procs");
after(() => db.cleanup());

interface Out { worker: string; claimed: string[] }

/** Start `modes.length` real node processes on one database, release them together, collect what each claimed. */
async function race(path: string, modes: string[], nowMs: number): Promise<Out[]> {
  const procs: ChildProcess[] = [];
  const outs: Promise<Out>[] = [];
  const ready: Promise<void>[] = [];
  modes.forEach((mode, i) => {
    const p = spawn(process.execPath, [child, path, `proc-${i}`, String(nowMs), mode], { stdio: ["pipe", "pipe", "inherit"], env: {} });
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
  const d = makeDeps(s2, clock.now);
  assert.equal(dispatchNext(d, "parent").claimed, null, "while the dead worker's lease is live nobody else gets it");
  clock.advance(LEASE_MS + 1);
  reapExpired(d);
  clock.advance(300_000);
  const again = dispatchNext(d, "parent").claimed!;
  assert.deepEqual([again.task.id, again.fence, again.task.leaseOwner], ["T1", 3, "parent"]);
  s.close();
  s2.close();
});
