import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Store, StoreError } from "./index.ts";

const worker = fileURLToPath(new URL("./fixtures/worker.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "kiln-store-proc-"));
const children = new Set<ChildProcess>();
after(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const clock = () => new Date();
const dbPath = (name: string) => join(dir, `${name}.sqlite`);

function start(args: string[]): { child: ChildProcess; lines: Promise<string[]>; exited: Promise<number | null> } {
  // Explicit env: the child needs nothing from the parent.
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", worker, ...args], {
    env: {},
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.add(child);
  let out = "";
  child.stdout!.on("data", (d: Buffer) => {
    out += d.toString();
    outputs.set(child, out);
  });
  const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
  const lines = exited.then(() => out.split("\n").filter(Boolean));
  return { child, lines, exited };
}

const outputs = new WeakMap<ChildProcess, string>();

function waitFor(child: ChildProcess, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const seen = () => (outputs.get(child) ?? "").split("\n").includes(line);
    if (seen()) return resolve();
    const onData = () => {
      if (seen()) {
        child.stdout!.off("data", onData);
        resolve();
      }
    };
    child.stdout!.on("data", onData);
    child.on("exit", (code) => reject(new Error(`worker exited (${code}) before printing ${line}`)));
  });
}

async function killHard(child: ChildProcess): Promise<void> {
  const done = new Promise((res) => child.on("exit", res));
  child.kill("SIGKILL");
  await done;
}

test("AC2: separate processes cannot reserve more than max_runs, and every run id is unique", async () => {
  const p = dbPath("reserve");
  const seed = Store.open(p, { clock });
  seed.createTask({ id: "T1", project: "p", maxRuns: 200 });
  seed.close();
  const go1 = join(dir, "go1-reserve");
  const go2 = join(dir, "go2-reserve");
  const procs = Array.from({ length: 5 }, () => start(["reserve", p, "T1", go1, go2]));
  await Promise.all(procs.map((pr) => waitFor(pr.child, "ready")));
  writeFileSync(go1, "");
  await Promise.all(procs.map((pr) => waitFor(pr.child, "first")));
  writeFileSync(go2, "");
  const results = await Promise.all(procs.map(async (pr) => JSON.parse((await pr.lines).at(-1) ?? "null") as number[]));
  const all = results.flat();
  assert.equal(all.length, 200);
  assert.equal(new Set(all).size, 200);
  assert.ok(results.every((r) => r.length >= 1), "every worker reserved its guaranteed first run before the race");
  const check = Store.open(p, { clock });
  assert.equal(check.getTask("T1")?.runs, 200);
  assert.deepEqual(check.listRuns("T1").map((r) => r.seq), Array.from({ length: 200 }, (_, i) => i + 1));
  check.close();
});

test("AC2: two connections in one process also respect max_runs", () => {
  const p = dbPath("two-conn");
  const a = Store.open(p, { clock });
  const b = Store.open(p, { clock });
  a.createTask({ id: "T1", project: "p", maxRuns: 1 });
  a.reserveRun("T1", "x");
  assert.throws(() => b.reserveRun("T1", "x"), (e) => e instanceof StoreError && e.code === "MAX_RUNS_EXCEEDED");
  a.close();
  b.close();
});

test("AC4: events committed before SIGKILL are readable after reopen", async () => {
  const p = dbPath("kill-events");
  const seed = Store.open(p, { clock });
  seed.createTask({ id: "T1", project: "p", maxRuns: 1 });
  seed.close();
  const { child } = start(["write-events", p, "T1"]);
  await waitFor(child, "ready");
  await killHard(child);
  const store = Store.open(p, { clock });
  const seqs = store.listEvents("T1").map((e) => e.seq);
  assert.ok(seqs.length >= 5);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1), "no gaps or reordering");
  store.close();
});

test("AC4: an uncommitted write is gone after SIGKILL and the db is still usable", async () => {
  const p = dbPath("kill-uncommitted");
  const seed = Store.open(p, { clock });
  seed.createTask({ id: "T1", project: "p", maxRuns: 1 });
  seed.appendEvent({ taskId: "T1", type: "committed" });
  seed.close();
  const { child } = start(["uncommitted", p, "T1"]);
  await waitFor(child, "ready");
  await killHard(child);
  const store = Store.open(p, { clock });
  assert.deepEqual(store.listEvents("T1").map((e) => e.type), ["committed"]);
  store.appendEvent({ taskId: "T1", type: "after" });
  store.close();
});

test("AC4 + H7: pending push survives SIGKILL, and a new push of another sha is refused until reconciled", async () => {
  const p = dbPath("kill-push");
  Store.open(p, { clock }).close();
  const { child } = start(["begin-push", p, "proj", "kiln/T1", "sha-pending"]);
  await waitFor(child, "pending");
  await killHard(child);
  const store = Store.open(p, { clock });
  assert.equal(store.getPushState("proj", "kiln/T1").pendingPushSha, "sha-pending");
  assert.throws(() => store.beginPush("proj", "kiln/T1", "sha-other"), (e) => e instanceof StoreError && e.code === "PUSH_PENDING");
  assert.equal(store.reconcilePush("proj", "kiln/T1", "sha-pending").outcome, "promoted");
  assert.equal(store.getPushState("proj", "kiln/T1").lastPushedSha, "sha-pending");
  store.close();
});

test("lock: a second process is refused while the holder lives, and recovers once the holder is SIGKILLed", async () => {
  const p = dbPath("kill-lock");
  const store = Store.open(p, { clock });
  const { child } = start(["hold-lock", p, "T1"]);
  await waitFor(child, "locked");
  assert.throws(() => store.acquireTaskLock("T1"), (e) => e instanceof StoreError && e.code === "LOCK_HELD");
  await killHard(child);
  const lock = store.acquireTaskLock("T1");
  assert.equal(lock.token, 2);
  store.close();
});

test("lock: two processes racing for one lock, exactly one wins", async () => {
  const p = dbPath("lock-race");
  Store.open(p, { clock }).close();
  const a = start(["hold-lock", p, "T1"]);
  const b = start(["hold-lock", p, "T1"]);
  const lines = await Promise.race([
    Promise.all([a.lines, b.lines]),
    new Promise<null>((res) => setTimeout(() => res(null), 1500)),
  ]);
  assert.equal(lines, null, "the winner must still be holding the lock");
  const loser = [a, b].find((x) => x.child.exitCode !== null);
  assert.ok(loser, "exactly one process must have been refused");
  assert.deepEqual(await loser.lines, ["refused"]);
  assert.equal([a, b].filter((x) => x.child.exitCode === null).length, 1);
  const raw = new DatabaseSync(p);
  assert.equal((raw.prepare("SELECT count(*) AS c FROM locks WHERE owner IS NOT NULL").get() as { c: number }).c, 1);
  raw.close();
});
