import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { createContainer, createRunDatabase, createSlot, destroySlot, dropRunDatabase, execInContainer, gradingEnv, startContainer, DB_IMAGE } from "../../src/workspace/index.ts";
import type { ContainerHandle, RunDatabase, Slot } from "../../src/workspace/index.ts";
import { holdDbLock, withDbLock } from "../../src/workspace/db-lock.ts";
import { docker, dockerEnv } from "../../src/workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "./docker-helpers.ts";
import type { TestEnv } from "./docker-helpers.ts";
import { psqlRead } from "./psql-read.ts";
import { PSQL_PROBE_TIMEOUT_MS, psqlProbe, waitForExitZero } from "./wait-ready.ts";

const APP = await readFile(new URL("./pg-app.cjs", import.meta.url), "utf8");
const SLOT_INDEX = 4;
const BASE = 3000;

let t: TestEnv;
let project: string;
let slot: Slot;
let counter = 0;

const run = async (c: ContainerHandle, args: string[]): Promise<string> => (await execInContainer(c, { args, timeoutMs: 60_000 })).stdout.toString().trim();
const get = (url: string): Promise<string> =>
  run(slot.runner, ["node", "-e", `fetch(process.argv[1]).then(async (r) => console.log(await r.text()), (e) => console.log("ERR " + e.cause?.code))`, url]);
const query = async (c: ContainerHandle, url: string, sql: string): Promise<{ rows?: string[][]; error?: string }> =>
  JSON.parse(await run(c, ["node", "-e", APP, "query", url, sql]));
const psql = (sql: string): Promise<string> => run(slot.db, ["psql", "-X", "-At", "-U", "postgres", "-d", "postgres", "-c", sql]);
/** A container shaped like the evaluator's app container, with its own fresh database, removed (by name) afterwards. */
async function withGrader<T>(name: string, fn: (grader: ContainerHandle, db: RunDatabase) => Promise<T>): Promise<T> {
  const db = await createRunDatabase(slot, { name });
  const grader = await createContainer({
    name: `kiln.${slot.key}.grader${counter++}`, image: t.image, labels: { ...slot.labels, "kiln.role": "grader" }, network: slot.network, networkAlias: "app",
    env: gradingEnv(slot, db), user: "10001:10001", command: ["sleep", "infinity"],
  });
  await startContainer(grader);
  try {
    return await fn(grader, db);
  } finally {
    await docker(["rm", "-f", grader.name], { timeoutMs: 120_000 }).catch(() => {});
    await db.drop();
  }
}
const WAITING = "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted";
const GRANTED = "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted";
/** Wait until a read-only count reaches `want`; a condition, bounded, never a bare delay. */
async function countReaches(sql: string, want: number, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (Number(await psqlRead(slot.db, sql, 10_000)) === want) return;
    assert.ok(Date.now() < deadline, `${what}: the count never reached ${want}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const withDb = (url: string, name: string): string => url.replace(/\/[^/]+$/, `/${name}`);

async function waitFor(url: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if (!(await get(url)).startsWith("ERR")) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} never answered`);
}

before(async () => {
  t = await setupTestEnv();
  project = `t${t.id}`;
  slot = await createSlot({
    projectId: project, slotId: t.newSlotId(), mirrorPath: t.mirror, env: {}, image: t.image, labels: t.labels,
    allowlist: [], database: true, ports: { app: BASE }, slotIndex: SLOT_INDEX,
  });
}, { timeout: 25 * 60_000 });

after(async () => {
  await destroySlot(project, slot.slotId).catch(() => {});
  await t.cleanup();
});

describe("port and DB of a slot (spec 4.1, 7.4)", () => {
  test("the DB image is pinned by tag and digest, and the runner env carries PORT, DATABASE_URL and NO_PROXY with db and app", async () => {
    assert.match(DB_IMAGE, /^postgres:[\w.-]+@sha256:[0-9a-f]{64}$/);
    const info = JSON.parse(await docker(["inspect", "--format", "{{json .Config.Env}}", slot.runner.name], { timeoutMs: 120_000 })) as string[];
    const env = Object.fromEntries(info.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    assert.equal(env["PORT"], String(BASE + SLOT_INDEX * 10));
    assert.equal(env["DATABASE_URL"], slot.runnerDatabaseUrl);
    assert.match(env["DATABASE_URL"] ?? "", /^postgres:\/\/u_runner:[0-9a-f]+@db:5432\/runner$/);
    for (const k of ["NO_PROXY", "no_proxy"]) assert.equal(env[k], "localhost,127.0.0.1,db,app");
    await withGrader("run_envchk", async (grader) => {
      const genv = JSON.parse(await docker(["inspect", "--format", "{{json .Config.Env}}", grader.name], { timeoutMs: 120_000 })) as string[];
      assert.ok(genv.includes(`PORT=${BASE + SLOT_INDEX * 10 + 1}`));
      assert.ok(genv.includes("NO_PROXY=localhost,127.0.0.1,db,app"));
    });
  });

  test("the evaluator's app runs next to the runner's app: different ports, different databases, neither sees the other's data", async () => {
    await query(slot.runner, slot.runnerDatabaseUrl ?? "", "DROP TABLE IF EXISTS notes");
    await withGrader("run_grade1", async (grader) => {
      const pRunner = slot.ports["app"] ?? 0;
      const pGrader = slot.graderPorts["app"] ?? 0;
      assert.notEqual(pRunner, pGrader);
      // Two app-like processes, each with the env its container was created with: PORT and DATABASE_URL.
      const a = execInContainer(slot.runner, { args: ["node", "-e", APP, "serve"], timeoutMs: 170_000 });
      const b = execInContainer(grader, { args: ["node", "-e", APP, "serve"], timeoutMs: 170_000 });
      const urlA = `http://localhost:${pRunner}`;
      const urlB = `http://app:${pGrader}`;
      try {
        await waitFor(`${urlA}/db`);
        await waitFor(`${urlB}/db`);
        assert.equal(await get(`${urlA}/db`), '"runner"');
        assert.equal(await get(`${urlB}/db`), '"run_grade1"');
        assert.equal(await get(`${urlA}/put?v=runner-data`), "ok");
        assert.equal(await get(`${urlB}/put?v=grader-data`), "ok");
        assert.equal(await get(`${urlA}/rows`), '["runner-data"]');
        assert.equal(await get(`${urlB}/rows`), '["grader-data"]');
        // The runner can reach the graded app over the network, but only through its own port.
        assert.equal(await get(`http://app:${pRunner}/db`), "ERR ECONNREFUSED");
      } finally {
        await get(`${urlA}/quit`);
        await get(`${urlB}/quit`);
        await Promise.all([a, b]);
      }
    });
  });

  test("the runner's role cannot connect to the grading DB or the template, and the grader's role cannot connect to the runner's DB", async () => {
    const runnerUrl = slot.runnerDatabaseUrl ?? "";
    const own = await query(slot.runner, runnerUrl, "SELECT 1");
    assert.deepEqual(own.rows, [["1"]]);
    await withGrader("run_grade3", async (grader, db) => {
      for (const name of ["run_grade3", "kiln_template", "postgres"]) {
        const r = await query(slot.runner, withDb(runnerUrl, name), "SELECT 1");
        assert.match(r.error ?? "FAILED TO FAIL", /permission denied|not currently accepting|not allowed/i, name);
      }
      assert.match((await query(grader, withDb(db.url, "runner"), "SELECT 1")).error ?? "FAILED TO FAIL", /permission denied/i);
    });
    const wrongUser = await query(slot.runner, runnerUrl.replace("u_runner", "postgres"), "SELECT 1");
    assert.match(wrongUser.error ?? "FAILED TO FAIL", /authentication|password/i, "the superuser has no network login");
  });

  test("every grading run gets a fresh database from the clean template; drop removes the database and its role, the runner's stays", async () => {
    const first = await createRunDatabase(slot, { name: "run_grade1" });
    await query(slot.runner, first.url, "CREATE TABLE leftover (v text)");
    assert.equal(await psql("SELECT datname FROM pg_database WHERE datname = 'run_grade1'"), "run_grade1");
    await first.drop();
    await first.drop();
    assert.equal(await psql("SELECT count(*) FROM pg_database WHERE datname = 'run_grade1'"), "0");
    assert.equal(await psql("SELECT count(*) FROM pg_roles WHERE rolname = 'u_run_grade1'"), "0");
    const second = await createRunDatabase(slot, { name: "run_grade1" });
    const tables = await query(slot.runner, second.url, "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'");
    assert.deepEqual(tables.rows, [["0"]], "a new database does not inherit the tables of an earlier run");
    await second.drop();
    await query(slot.runner, slot.runnerDatabaseUrl ?? "", "CREATE TABLE IF NOT EXISTS keep (v text)");
    await query(slot.runner, slot.runnerDatabaseUrl ?? "", "INSERT INTO keep VALUES ('still-here')");
    const third = await createRunDatabase(slot);
    await third.drop();
    assert.deepEqual((await query(slot.runner, slot.runnerDatabaseUrl ?? "", "SELECT v FROM keep")).rows, [["still-here"]], "dropping a run database leaves the runner's");
  });

  test("bad database names are rejected", async () => {
    for (const name of ["", "A", "x;drop", "a b", "kiln_template", "postgres", "template0", "template1", "x".repeat(60)]) {
      await assert.rejects(createRunDatabase(slot, { name }), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC", JSON.stringify(name));
    }
  });

  test("a name that is taken fails without touching the existing database", async () => {
    const first = await createRunDatabase(slot, { name: "run_dup" });
    await query(slot.runner, first.url, "CREATE TABLE keep (v text)");
    await query(slot.runner, first.url, "INSERT INTO keep VALUES ('x')");
    await assert.rejects(createRunDatabase(slot, { name: "run_dup" }), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
    assert.deepEqual((await query(slot.runner, first.url, "SELECT v FROM keep")).rows, [["x"]], "the first database survived the failed second create");
    await first.drop();
  });

  test("a crash between the steps of a create leaves nothing behind: a retry or a drop cleans the orphan", async () => {
    // After step 1 (CREATE ROLE): only the role exists. A retry of the same name works and leaves no residue.
    await psql(`CREATE ROLE "u_run_orphan1" LOGIN PASSWORD 'old'`);
    const again = await createRunDatabase(slot, { name: "run_orphan1" });
    assert.deepEqual((await query(slot.runner, again.url, "SELECT 1")).rows, [["1"]]);
    await again.drop();
    // After step 2 (CREATE DATABASE, before REVOKE): role and database exist. A retry says the name is taken; drop cleans it.
    await psql(`CREATE ROLE "u_run_orphan2" LOGIN PASSWORD 'old'`);
    await psql(`CREATE DATABASE "run_orphan2" TEMPLATE kiln_template OWNER "u_run_orphan2"`);
    await assert.rejects(createRunDatabase(slot, { name: "run_orphan2" }), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
    await dropRunDatabase(slot, "run_orphan2");
    const fresh = await createRunDatabase(slot, { name: "run_orphan2" });
    await fresh.drop();
    for (const n of ["run_orphan1", "run_orphan2"]) {
      assert.equal(await psql(`SELECT (SELECT count(*) FROM pg_roles WHERE rolname = 'u_${n}') + (SELECT count(*) FROM pg_database WHERE datname = '${n}')`), "0", n);
    }
  });

  test("a stopped DB container is an infra error (DB_FAILED), a slot without a DB container is INVALID_SPEC", async () => {
    const stopped = await createRunDatabase(slot, { name: "run_stop" });
    await docker(["stop", slot.db.name], { timeoutMs: 120_000 });
    try {
      await assert.rejects(createRunDatabase(slot, { name: "run_stop2" }), (e: Error) => (e as { code?: string }).code === "DB_FAILED");
      await assert.rejects(stopped.drop(), (e: Error) => (e as { code?: string }).code === "DB_FAILED");
    } finally {
      await docker(["start", slot.db.name], { timeoutMs: 120_000 });
    }
    // The same kind of connection as `psql` above (the unix socket), and the exit code, not the text: pg_isready prints text while it rejects.
    await waitForExitZero("the restarted database", psqlProbe(slot.db, PSQL_PROBE_TIMEOUT_MS));
    await stopped.drop();
    const bare = { ...slot, db: { ...slot.db, name: "kiln.no-such.db" } };
    await assert.rejects(createRunDatabase(bare), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
  });

  // Issue #99: the in-process queue does not cover separate processes; the advisory lock in the database does (L56, L57).
  // The test holds the lock itself, starts three real processes, and waits until PostgreSQL shows all three waiting for it.
  // Without the database lock they never wait, and the test fails at that wait, on every run.
  test("three processes creating the same database at once: one wins, two get INVALID_SPEC, and all three wait on the database lock", async () => {
    const childCode = `const m = await import(process.argv[1]); await new Promise((r) => process.stdin.once("data", r));
      try { await m.createRunDatabase(m.openSlot(process.argv[2], process.argv[3]), { name: process.argv[4] }); console.log("OK"); } catch (e) { console.log("ERR " + e.code); } process.exit(0);`;
    const index = new URL("../../src/workspace/index.ts", import.meta.url).href;
    const lock = await holdDbLock(slot.db);
    let released = false;
    const release = async (): Promise<void> => { if (!released) { released = true; await lock.release(); } };
    const procs = [0, 1, 2].map(() => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, index, project, slot.slotId, "run_race"], { env: dockerEnv(), stdio: ["pipe", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
      const done = new Promise<string>((res) => child.once("close", () => res(out.trim())));
      child.stdin.write("go\n");
      return { child, done };
    });
    try {
      const deadline = Date.now() + 90_000;
      // psqlRead, not `psql`: a timeout of `psql` (execInContainer) restarts the container, which would drop the lock held here (L126).
      while (Number(await psqlRead(slot.db, WAITING, 10_000)) < 3) {
        assert.ok(Date.now() < deadline, "three sessions never waited on the advisory lock");
        await new Promise((r) => setTimeout(r, 100));
      }
      await release();
      const results = (await Promise.all(procs.map((p) => p.done))).sort();
      assert.deepEqual(results, ["ERR INVALID_SPEC", "ERR INVALID_SPEC", "OK"]);
      assert.equal(await psql("SELECT count(*) FROM pg_database WHERE datname = 'run_race'"), "1");
    } finally {
      for (const p of procs) p.child.kill("SIGKILL");
      await release();
      await dropRunDatabase(slot, "run_race");
    }
    assert.equal(await psql("SELECT (SELECT count(*) FROM pg_roles WHERE rolname = 'u_run_race') + (SELECT count(*) FROM pg_database WHERE datname = 'run_race')"), "0");
  });

  // Issue #99, L113: measured limit of the lock. A docker restart ends the lock session without a word.
  test("a restart of the DB container during a locked call loses the lock unseen: a second holder gets in and the first call finishes without an error", async () => {
    let second: Awaited<ReturnType<typeof holdDbLock>> | undefined;
    const first = await withDbLock(slot.db, async () => {
      await docker(["restart", slot.db.name], { timeoutMs: 120_000 });
      await waitForExitZero("the database after the locked restart", psqlProbe(slot.db, PSQL_PROBE_TIMEOUT_MS));
      second = await holdDbLock(slot.db, 20_000);
      return "finished";
    });
    assert.equal(first, "finished");
    assert.ok(second, "the second holder was let in while the first call was still running");
    await second.release();
  });

  // Issue #99, review point 5: a waiter that timed out must not take the lock later, although only its docker client was killed.
  test("a waiter that timed out leaves no session behind: no waiting session, and no lock held after the holder releases", async () => {
    const holder = await holdDbLock(slot.db);
    try {
      await assert.rejects(holdDbLock(slot.db, 3_000), /within 3 s/);
      await countReaches(WAITING, 0, "the timed-out waiter's psql session is still waiting for the lock");
    } finally {
      await holder.release();
    }
    await countReaches(GRANTED, 0, "a session still holds the lock after the holder released");
  });

  test("destroySlot removes the DB container and its volume with the rest, by label", async () => {
    const before = await leftovers(t.id);
    assert.ok(before.some((l) => l.startsWith("volume") && l.includes("dbdata")), "the DB volume carries the test label");
    assert.ok(before.some((l) => l.startsWith("container")), "the slot has labelled containers");
    assert.ok((await docker(["ps", "-aq", "--filter", `name=^kiln.${slot.key}.db$`], { timeoutMs: 120_000 })).length > 0);
    await destroySlot(project, slot.slotId);
    assert.deepEqual(await leftovers(t.id), []);
    assert.equal(await docker(["volume", "ls", "-q", "--filter", `name=${slot.key}.dbdata`], { timeoutMs: 120_000 }), "");
  });
});
