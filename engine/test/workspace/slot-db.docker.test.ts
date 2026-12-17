import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { createContainer, createRunDatabase, createSlot, destroySlot, execInContainer, gradingEnv, startContainer, DB_IMAGE } from "../../src/workspace/index.ts";
import type { ContainerHandle, RunDatabase, Slot } from "../../src/workspace/index.ts";
import { docker } from "../../src/workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "./docker-helpers.ts";
import type { TestEnv } from "./docker-helpers.ts";

const APP = await readFile(new URL("./pg-app.cjs", import.meta.url), "utf8");
const SLOT_INDEX = 4;
const BASE = 3000;

let t: TestEnv;
let project: string;
let slot: Slot;
let grader: ContainerHandle;
let gradeDb: RunDatabase;

const run = async (c: ContainerHandle, args: string[]): Promise<string> => (await execInContainer(c, { args, timeoutMs: 60_000 })).stdout.toString().trim();
const get = (url: string): Promise<string> =>
  run(slot.runner, ["node", "-e", `fetch(process.argv[1]).then(async (r) => console.log(await r.text()), (e) => console.log("ERR " + e.cause?.code))`, url]);
const query = async (c: ContainerHandle, url: string, sql: string): Promise<{ rows?: string[][]; error?: string }> =>
  JSON.parse(await run(c, ["node", "-e", APP, "query", url, sql]));
const psql = (sql: string): Promise<string> => run(slot.db, ["psql", "-X", "-At", "-U", "postgres", "-d", "postgres", "-c", sql]);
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
  gradeDb = await createRunDatabase(slot, { name: "run_grade1" });
  grader = (await createContainer({
    name: `kiln.${slot.key}.grader`, image: t.image, labels: { ...slot.labels, "kiln.role": "grader" }, network: slot.network, networkAlias: "app",
    env: gradingEnv(slot, gradeDb), user: "10001:10001", command: ["sleep", "infinity"],
  }));
  await startContainer(grader);
}, { timeout: 25 * 60_000 });

after(async () => {
  await destroySlot(project, slot.slotId).catch(() => {});
  await t.cleanup();
});

describe("port and DB of a slot (spec 4.1, 7.4)", () => {
  test("the DB image is pinned by tag and digest, and the runner env carries PORT, DATABASE_URL and NO_PROXY with db and app", async () => {
    assert.match(DB_IMAGE, /^postgres:[\w.-]+@sha256:[0-9a-f]{64}$/);
    const info = JSON.parse(await docker(["inspect", "--format", "{{json .Config.Env}}", slot.runner.name])) as string[];
    const env = Object.fromEntries(info.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    assert.equal(env["PORT"], String(BASE + SLOT_INDEX * 10));
    assert.equal(env["DATABASE_URL"], slot.runnerDatabaseUrl);
    assert.match(env["DATABASE_URL"] ?? "", /^postgres:\/\/u_runner:[0-9a-f]+@db:5432\/runner$/);
    for (const k of ["NO_PROXY", "no_proxy"]) assert.equal(env[k], "localhost,127.0.0.1,db,app");
    const genv = JSON.parse(await docker(["inspect", "--format", "{{json .Config.Env}}", grader.name])) as string[];
    assert.ok(genv.includes(`PORT=${BASE + SLOT_INDEX * 10 + 1}`));
    assert.ok(genv.includes("NO_PROXY=localhost,127.0.0.1,db,app"));
  });

  test("the evaluator's app runs next to the runner's app: different ports, different databases, neither sees the other's data", async () => {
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

  test("the runner's role cannot connect to the grading DB or the template, and the grader's role cannot connect to the runner's DB", async () => {
    const runnerUrl = slot.runnerDatabaseUrl ?? "";
    const own = await query(slot.runner, runnerUrl, "SELECT 1");
    assert.deepEqual(own.rows, [["1"]]);
    for (const name of ["run_grade1", "kiln_template", "postgres"]) {
      const r = await query(slot.runner, withDb(runnerUrl, name), "SELECT 1");
      assert.match(r.error ?? "FAILED TO FAIL", /permission denied|not currently accepting|not allowed/i, name);
    }
    assert.match((await query(grader, withDb(gradeDb.url, "runner"), "SELECT 1")).error ?? "FAILED TO FAIL", /permission denied/i);
    const wrongUser = await query(slot.runner, runnerUrl.replace("u_runner", "postgres"), "SELECT 1");
    assert.match(wrongUser.error ?? "FAILED TO FAIL", /authentication|password/i, "the superuser has no network login");
  });

  test("every grading run gets a fresh database from the clean template; drop removes the database and its role, the runner's stays", async () => {
    assert.equal(await psql("SELECT datname FROM pg_database WHERE datname = 'run_grade1'"), "run_grade1");
    await gradeDb.drop();
    await gradeDb.drop();
    assert.equal(await psql("SELECT count(*) FROM pg_database WHERE datname = 'run_grade1'"), "0");
    assert.equal(await psql("SELECT count(*) FROM pg_roles WHERE rolname = 'u_run_grade1'"), "0");
    const second = await createRunDatabase(slot, { name: "run_grade2" });
    const tables = await query(grader, second.url, "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'");
    assert.deepEqual(tables.rows, [["0"]], "a new database does not inherit the tables of an earlier run");
    await second.drop();
    const notes = await query(slot.runner, slot.runnerDatabaseUrl ?? "", "SELECT v FROM notes");
    assert.deepEqual(notes.rows, [["runner-data"]]);
  });

  test("bad database names are rejected", async () => {
    for (const name of ["", "A", "x;drop", "a b", "kiln_template", "x".repeat(60)]) {
      await assert.rejects(createRunDatabase(slot, { name }), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC", JSON.stringify(name));
    }
  });

  test("a name that is taken fails without touching the existing database (the role is the atomic claim)", async () => {
    const first = await createRunDatabase(slot, { name: "run_dup" });
    await query(slot.runner, first.url, "CREATE TABLE keep (v text)");
    await assert.rejects(createRunDatabase(slot, { name: "run_dup" }), (e: Error) => (e as { code?: string }).code === "DB_FAILED");
    assert.deepEqual((await query(slot.runner, first.url, "SELECT count(*) FROM keep")).rows, [["0"]], "the first database survived the failed second create");
    await first.drop();
  });

  test("a slot created without a database says so with INVALID_SPEC", async () => {
    const bare = { ...slot, db: { ...slot.db, name: "kiln.no-such.db" } };
    await assert.rejects(createRunDatabase(bare), (e: Error) => (e as { code?: string }).code === "INVALID_SPEC");
  });

  test("destroySlot removes the DB container and its volume with the rest, by label", async () => {
    const before = await leftovers(t.id);
    assert.ok(before.some((l) => l.startsWith("volume") && l.includes("dbdata")), "the DB volume carries the test label");
    assert.ok(before.some((l) => l.startsWith("container")), "the slot has labelled containers");
    assert.ok((await docker(["ps", "-aq", "--filter", `name=^kiln.${slot.key}.db$`])).length > 0);
    await destroySlot(project, slot.slotId);
    assert.deepEqual(await leftovers(t.id), []);
    assert.equal(await docker(["volume", "ls", "-q", "--filter", `name=${slot.key}.dbdata`]), "");
  });
});
