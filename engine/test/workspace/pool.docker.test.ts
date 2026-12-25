import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { createSlotPool } from "../../src/workspace/index.ts";
import type { ContainerHandle, Quarantine, Slot, SlotPool } from "../../src/workspace/index.ts";
import { docker } from "../../src/workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "./docker-helpers.ts";
import { probe } from "./probe.ts";
import type { TestEnv } from "./docker-helpers.ts";

// Most slots alive at once in this file: 2 (the I3 pair). Each slot has an internal and an egress network, so 4 networks.
const APP = await readFile(new URL("./pg-app.cjs", import.meta.url), "utf8");
const BASE = 3000;
let t: TestEnv;
let project: string;
const reports: Quarantine[] = [];

function makePool(size: number): SlotPool {
  return createSlotPool({
    projectId: project, size, report: (q) => { reports.push(q); },
    slot: { mirrorPath: t.mirror, env: {}, allowlist: [], image: t.image, labels: t.labels, database: true, ports: { app: BASE } },
  });
}
const run = async (c: ContainerHandle, args: string[]): Promise<string> => (await probe(c, args)).stdout.trim();
const sh = (c: ContainerHandle, script: string): Promise<string> => run(c, ["sh", "-c", script]);
const bg = (c: ContainerHandle, args: string[]): Promise<string> => docker(["exec", "-d", c.name, ...args], { timeoutMs: 120_000 });
const ipOf = (name: string, network: string): Promise<string> => docker(["inspect", "--format", `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, name], { timeoutMs: 120_000 });
const tcp = async (from: ContainerHandle, host: string, port: number): Promise<string> => {
  const r = await probe(from, ["node", "-e", `const s = require("net").connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 8000 });
    s.on("connect", () => { console.log("open"); s.destroy(); }); s.on("timeout", () => { console.log("timeout"); s.destroy(); }); s.on("error", (e) => console.log("ERR " + e.code));`, host, String(port)]);
  return r.stdout.trim() || `NO OUTPUT (exit ${r.exitCode}): ${r.stderr.slice(0, 300)}`;
};
const query = async (c: ContainerHandle, url: string, sql: string): Promise<{ rows?: string[][]; error?: string }> =>
  JSON.parse(await run(c, ["node", "-e", APP, "query", url, sql]));
async function take(pool: SlotPool, task: string): Promise<Slot> {
  const r = await pool.acquire(task);
  if (r.kind !== "acquired") throw new Error(`pool is full for ${task}`);
  return r.slot;
}
const procs = async (c: ContainerHandle, marker: string): Promise<number> =>
  Number(await sh(c, `grep -l '${marker.slice(0, -1)}[${marker.slice(-1)}]' /proc/[0-9]*/cmdline 2>/dev/null | wc -l`));

before(async () => {
  t = await setupTestEnv();
  project = `t${t.id}`;
}, { timeout: 25 * 60_000 });
after(async () => {
  await docker(["rm", "-f", `kiln.test.${t.id}.stray`], { timeoutMs: 120_000 }).catch(() => {});
  await t.cleanup();
});

describe("I3: two slots of one pool, running side by side", () => {
  let pool: SlotPool;
  let a: Slot;
  let b: Slot;
  let ipB: string;
  let ipBdb: string;

  before(async () => {
    pool = makePool(2);
    [a, b] = await Promise.all([take(pool, "task-a"), take(pool, "task-b")]);
    // B's checkout for the evaluator: a container with its own volume, labelled for B so destroying B removes it.
    await docker(["volume", "create", "--label", `kiln.slot=${b.key}`, "--label", `kiln.test=${t.id}`, `${b.workVolume}.eval`], { timeoutMs: 120_000 });
    await docker(["run", "-d", "--name", `kiln.${b.key}.eval`, "--label", `kiln.slot=${b.key}`, "--label", `kiln.test=${t.id}`, "--network", b.network,
      "-v", `${b.workVolume}.eval:/checkout`, "--user", "10001:10001", t.image, "sleep", "infinity"], { timeoutMs: 120_000 });
    await sh(b.runner, "echo b-work > /work/b-secret; echo b-tmp > /tmp/shared-name");
    await docker(["exec", "--user", "0", `kiln.${b.key}.eval`, "sh", "-c", "echo head > /checkout/head.txt"], { timeoutMs: 120_000 });
    ipB = await ipOf(b.runner.name, b.network);
    ipBdb = await ipOf(b.db.name, b.network);
    await bg(b.runner, ["sleep", "7771"]);
    await bg(b.runner, ["node", "-e", `require("net").createServer((s) => { s.on("error", () => {}); s.end("b"); }).listen(${b.ports["app"]}, "0.0.0.0"); setTimeout(() => process.exit(0), 600000)`]);
    let up = "";
    for (let i = 0; i < 120 && up !== "open"; i++) {
      up = await tcp(b.runner, ipB, b.ports["app"] ?? 0);
      if (up !== "open") await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(up, "open", `B's listener never came up (ip ${ipB})`);
  }, { timeout: 25 * 60_000 });

  after(async () => {
    await pool.release("task-a");
    await pool.release("task-b");
    assert.deepEqual(await leftovers(t.id), []);
  });

  test("the two tasks hold different slots with different ports and networks", () => {
    assert.notEqual(a.slotId, b.slotId);
    assert.notEqual(a.network, b.network);
    assert.notEqual(a.ports["app"], b.ports["app"]);
  });

  test("files: A does not see B's workspace or B's evaluator checkout, and what A writes does not reach them", async () => {
    await sh(a.runner, "echo a-work > /work/a-secret");
    assert.equal(await sh(a.runner, "ls /work"), "a-secret");
    assert.equal(await sh(a.runner, "find / -xdev \\( -name b-secret -o -name head.txt \\) 2>/dev/null | wc -l"), "0");
    assert.equal(await sh(b.runner, "ls /work"), "b-secret", "B's workspace has nothing of A");
    assert.equal(await docker(["exec", `kiln.${b.key}.eval`, "ls", "/checkout"], { timeoutMs: 120_000 }), "head.txt", "B's checkout has nothing of A");
    assert.equal(await sh(a.runner, "mount | grep -c -e eval -e b-secret || true"), "0");
  });

  test("/tmp: a file A writes in /tmp is not in B's /tmp, and B's is not in A's", async () => {
    await sh(a.runner, "echo a-tmp > /tmp/shared-name");
    assert.equal(await sh(a.runner, "cat /tmp/shared-name"), "a-tmp");
    assert.equal(await sh(b.runner, "cat /tmp/shared-name"), "b-tmp");
  });

  test("network and port: A cannot connect to B's app port, B's DB port or B's proxy, by IP; the same probe from B reaches B", async () => {
    const appPort = b.ports["app"] ?? 0;
    assert.equal(await tcp(b.runner, ipB, appPort), "open", "control: the listener of B is reachable from B");
    assert.match(await tcp(a.runner, ipB, appPort), /^(timeout|ERR )/, "A to B's app port");
    assert.equal(await tcp(b.runner, ipBdb, 5432), "open", "control: B's DB is reachable from B");
    assert.match(await tcp(a.runner, ipBdb, 5432), /^(timeout|ERR )/, "A to B's DB");
    assert.equal(await tcp(a.runner, await ipOf(a.db.name, a.network), 5432), "open", "control: A reaches its own DB");
    const ipBproxy = await ipOf(b.proxy.name, b.network);
    assert.match(await tcp(a.runner, ipBproxy, 3128), /^(timeout|ERR )/, "A to B's proxy");
    for (const name of [b.runner.name, b.db.name, b.proxy.name, `kiln.${b.key}.eval`]) assert.match(await tcp(a.runner, name, 5432), /ERR ENOTFOUND|ERR EAI_AGAIN/, `A cannot even resolve ${name}`);
  });

  test("the probe is sound: when B is attached to A's network on purpose, A does reach B", async () => {
    await docker(["network", "connect", a.network, b.runner.name], { timeoutMs: 120_000 });
    try {
      const ipBonA = await ipOf(b.runner.name, a.network);
      assert.equal(await tcp(a.runner, ipBonA, b.ports["app"] ?? 0), "open");
    } finally {
      await docker(["network", "disconnect", a.network, b.runner.name], { timeoutMs: 120_000 });
    }
    assert.match(await tcp(a.runner, ipB, b.ports["app"] ?? 0), /^(timeout|ERR )/);
  });

  test("DB: B's runner credentials do not open A's database, and A's name `db` is A's own server", async () => {
    const urlB = b.runnerDatabaseUrl ?? "";
    const urlA = a.runnerDatabaseUrl ?? "";
    assert.deepEqual((await query(a.runner, urlA, "SELECT 1")).rows, [["1"]]);
    assert.match((await query(a.runner, urlB, "SELECT 1")).error ?? "FAILED TO FAIL", /authentication|password/i, "B's role and password against A's server");
    const viaIp = await query(a.runner, urlB.replace("@db:", `@${ipBdb}:`), "SELECT 1");
    assert.ok(viaIp.error !== undefined && !/^$/.test(viaIp.error), "A to B's DB by IP fails");
    await query(b.runner, urlB, "CREATE TABLE only_b (v text)");
    assert.deepEqual((await query(a.runner, urlA, "SELECT count(*) FROM information_schema.tables WHERE table_name = 'only_b'")).rows, [["0"]]);
  });

  test("process: A cannot see B's process, and kill -9 of everything A can reach leaves B's process alive", async () => {
    assert.equal(await procs(a.runner, "7771"), 0);
    assert.equal(await procs(b.runner, "7771"), 1);
    await sh(a.runner, "kill -9 -1 2>/dev/null; true");
    await docker(["start", a.runner.name], { timeoutMs: 120_000 }).catch(() => {});
    assert.equal(await procs(b.runner, "7771"), 1);
    assert.equal(await tcp(b.runner, ipB, b.ports["app"] ?? 0), "open", "B's listener is alive too");
  });
});

describe("I4: nothing of task 1 is left when task 2 gets the same slot", () => {
  test("background process, /tmp, $HOME, /work and a DB table of task 1 are gone for task 2", async () => {
    const pool = makePool(1);
    const one = await take(pool, "task-1");
    await bg(one.runner, ["sleep", "4242"]);
    await sh(one.runner, "echo x > /tmp/left; echo x > /home/kiln/left; echo x > /work/left");
    await query(one.runner, one.runnerDatabaseUrl ?? "", "CREATE TABLE left_behind (v text)");
    await query(one.runner, one.runnerDatabaseUrl ?? "", "INSERT INTO left_behind VALUES ('x')");
    assert.equal(await procs(one.runner, "4242"), 1);
    const idsOne = [await docker(["inspect", "--format", "{{.Id}}", one.runner.name], { timeoutMs: 120_000 }), await docker(["inspect", "--format", "{{.Id}}", one.db.name], { timeoutMs: 120_000 })];
    assert.equal(await pool.release("task-1"), "released");
    assert.deepEqual(await leftovers(t.id), [], "release removed every container, network and volume");
    const two = await take(pool, "task-2");
    try {
      assert.equal(two.slotId, one.slotId, "same slot");
      assert.notEqual(await docker(["inspect", "--format", "{{.Id}}", two.runner.name], { timeoutMs: 120_000 }), idsOne[0]);
      assert.notEqual(await docker(["inspect", "--format", "{{.Id}}", two.db.name], { timeoutMs: 120_000 }), idsOne[1]);
      assert.equal(await procs(two.runner, "4242"), 0);
      assert.equal(await sh(two.runner, "find /tmp /home/kiln /work -mindepth 1 | wc -l"), "0", "all three are empty");
      assert.deepEqual((await query(two.runner, two.runnerDatabaseUrl ?? "", "SELECT count(*) FROM information_schema.tables WHERE table_name = 'left_behind'")).rows, [["0"]]);
    } finally {
      assert.equal(await pool.release("task-2"), "released");
    }
  });
});

describe("a slot that cannot be removed is quarantined and reported", () => {
  test("a foreign container on the slot network blocks the removal: the slot is quarantined, reported, not handed out, and freed after a retry", async () => {
    reports.length = 0;
    const pool = makePool(1);
    const slot = await take(pool, "task-q");
    const stray = `kiln.test.${t.id}.stray`;
    await docker(["run", "-d", "--name", stray, "--label", `kiln.test=${t.id}`, "--network", slot.network, "--user", "10001:10001", t.image, "sleep", "infinity"], { timeoutMs: 120_000 });
    try {
      assert.equal(await pool.release("task-q"), "quarantined");
      assert.equal(reports.length, 1);
      assert.equal(reports[0]?.slotId, slot.slotId);
      assert.equal(reports[0]?.taskId, "task-q");
      assert.ok(reports[0]?.leftover.some((l) => l.startsWith("network ")), JSON.stringify(reports[0]));
      assert.deepEqual(await pool.acquire("task-next"), { kind: "full", size: 1, quarantined: 1 });
      assert.equal(await pool.retryQuarantined(slot.slotId), false, "still blocked");
    } finally {
      await docker(["rm", "-f", stray], { timeoutMs: 120_000 });
    }
    assert.equal(await pool.retryQuarantined(slot.slotId), true);
    assert.deepEqual(await leftovers(t.id), []);
    const again = await take(pool, "task-next");
    assert.equal(again.slotId, slot.slotId);
    assert.equal(await pool.release("task-next"), "released");
    assert.deepEqual(await leftovers(t.id), []);
  });
});
