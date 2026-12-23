import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyWorkspaceError, createRunDatabase, dropRunDatabase, openSlot } from "../../src/workspace/index.ts";
import type { Slot } from "../../src/workspace/index.ts";
import { DB_LOCK_NOT_PROVED, holdDbLock } from "../../src/workspace/db-lock.ts";

// A fake docker that answers `ps` from files and records every psql script it receives on `exec`.
interface Fake { dir: string; slot: Slot; log: () => Promise<string[]>; set: (file: string, text: string) => Promise<void> }

async function fake(): Promise<Fake> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-dbfake-"));
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/bash
D=${dir}
case "$1" in
  ps) echo "$@" >> "$D/ps.args"; [ -f "$D/ps.exit" ] && exit "$(cat "$D/ps.exit")"; cat "$D/ps.out"; exit 0;;
  exec)
    IFS= read -r first
    case "$first" in *pg_advisory_lock*)
      echo LOCK >> "$D/log"; echo "$first" > "$D/lock.first"; echo KILN_DB_LOCKED; if [ -f "$D/lock.die" ]; then echo LOCK_LOST >> "$D/log"; exit 0; fi
      # Ends at stdin EOF, or within a second of the test removing its directory, so a lock that was never released cannot hang the run.
      while IFS= read -r -t 1 _ || [ $? -gt 128 ]; do [ -d "$D" ] || exit 0; done
      echo UNLOCK >> "$D/log"; exit 0;;
    esac
    mkdir "$D/busy" 2>/dev/null || echo OVERLAP >> "$D/log"
    rest=$(cat); in="$first"; [ -n "$rest" ] && in="$first
$rest"
    echo "$in" | tr '\\n' ' ' >> "$D/log"; echo >> "$D/log"
    if [ -f "$D/latch" ]; then touch "$D/entered"; while [ -f "$D/latch" ]; do sleep 0.02; done; fi
    sleep 0.1
    rmdir "$D/busy" 2>/dev/null
    if [ -s "$D/fail.on" ]; then case "$in" in *"$(cat "$D/fail.on")"*) if [ -s "$D/fail.err" ]; then cat "$D/fail.err" >&2; else echo "boom" >&2; fi; exit 1;; esac; fi
    case "$in" in *"SELECT (SELECT count"*) cat "$D/state.out";; esac
    exit 0;;
esac
exit 0
`);
  await chmod(bin, 0o755);
  const set = async (file: string, text: string): Promise<void> => { await writeFile(join(dir, file), text); };
  await set("ps.out", "kiln.p.s.db|running\n");
  await set("state.out", "0|0\n");
  await set("log", "");
  return { dir, slot: openSlot("p", "s", { bin }), set, log: async () => (await readFile(join(dir, "log"), "utf8")).split("\n").filter(Boolean) };
}

const code = (c: string) => (e: unknown): boolean => (e as { code?: string }).code === c;

test("the names postgres, template0, template1 and kiln_template are refused by create and by drop before docker is called", async () => {
  const slot = openSlot("p", "s", { bin: "/nonexistent/docker" });
  for (const name of ["postgres", "template0", "template1", "kiln_template", "Upper", "a;b", ""]) {
    await assert.rejects(createRunDatabase(slot, { name }), code("INVALID_SPEC"), `create ${name}`);
    await assert.rejects(dropRunDatabase(slot, name), code("INVALID_SPEC"), `drop ${name}`);
  }
});

test("container state: none is INVALID_SPEC; docker failing, exited, paused, restarting, dead, created and unknown output are DB_FAILED; running proceeds", async () => {
  const f = await fake();
  try {
    await f.set("ps.out", "");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("INVALID_SPEC"));
    for (const state of ["exited", "paused", "restarting", "dead", "created", "removing", "running\nrunning", "Running", "garbage"]) {
      await f.set("ps.out", state.split("\n").map((x) => `kiln.p.s.db|${x}`).join("\n") + "\n");
      await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("DB_FAILED"), state);
    }
    await f.set("ps.exit", "1");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("DB_FAILED"), "docker not answering");
    assert.deepEqual(await f.log(), [], "no statement ran in any of these states");
    await rm(join(f.dir, "ps.exit"));
    await f.set("ps.out", "kiln.p.s.db|running\n");
    const db = await createRunDatabase(f.slot, { name: "run_a" });
    assert.equal(db.name, "run_a");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("an existing database means the name is taken and nothing is dropped; an orphan role is replaced; an unreadable answer is DB_FAILED", async () => {
  const f = await fake();
  try {
    for (const state of ["0|1", "1|1"]) {
      await f.set("state.out", state + "\n");
      await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("INVALID_SPEC"), state);
    }
    assert.ok(!(await f.log()).some((l) => /DROP|CREATE/.test(l)), "a taken name changes nothing");
    for (const state of ["", "2|0", "x", "0|0|0"]) {
      await f.set("state.out", state + "\n");
      await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("DB_FAILED"), JSON.stringify(state));
    }
    await f.set("state.out", "1|0\n");
    await f.set("log", "");
    await createRunDatabase(f.slot, { name: "run_a" });
    const log = (await f.log()).join("\n");
    assert.ok(log.indexOf('DROP ROLE "u_run_a"') >= 0 && log.indexOf('DROP ROLE "u_run_a"') < log.indexOf("CREATE ROLE"), "the orphan role is dropped before the new one is made");
    await f.set("state.out", "0|0\n");
    await f.set("log", "");
    await createRunDatabase(f.slot, { name: "run_b" });
    assert.ok(!(await f.log()).some((l) => /DROP/.test(l)), "no orphan, no drop");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("cleanup after a failed step removes only what that call made", async () => {
  const f = await fake();
  try {
    await f.set("fail.on", "CREATE ROLE");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("DB_FAILED"));
    assert.ok(!(await f.log()).some((l) => /DROP/.test(l.replace(/SELECT.*/, ""))), "step 1 failed: nothing was made, nothing is dropped");
    await f.set("fail.on", "CREATE DATABASE");
    await f.set("log", "");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("DB_FAILED"));
    let log = (await f.log()).join("\n");
    assert.match(log, /DROP ROLE IF EXISTS "u_run_a"/);
    assert.doesNotMatch(log, /DROP DATABASE/, "step 2 failed: no database was made by this call, so none is dropped");
    await f.set("fail.on", "REVOKE");
    await f.set("log", "");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("DB_FAILED"));
    log = (await f.log()).join("\n");
    assert.match(log, /DROP DATABASE IF EXISTS "run_a"/);
    assert.match(log, /DROP ROLE IF EXISTS "u_run_a"/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

const children = (): number => process.getActiveResourcesInfo().filter((r) => r === "ProcessWrap").length;
const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
/** Wait for a file the fake writes; a condition, not a delay. */
async function appears(path: string): Promise<void> {
  for (;;) {
    if (await stat(path).then(() => true, () => false)) return;
    await new Promise((r) => setTimeout(r, 5));
  }
}

// L57: the first statement of the first create is held by a latch, so the other calls are provably "there" while it runs.
// Without the per-slot queue they would spawn docker at once; the count of docker clients is checked while the latch is held.
test("creates and drops of one slot never overlap (per-slot serialization), proved with a latch", async () => {
  const f = await fake();
  try {
    await f.set("latch", "");
    const a = createRunDatabase(f.slot, { name: "run_a" });
    await appears(join(f.dir, "entered"));
    const held = children();
    const b = createRunDatabase(f.slot, { name: "run_b" });
    const c = dropRunDatabase(f.slot, "run_c");
    await turn(); await turn();
    assert.equal(children(), held, "while the first statement is held, the other calls have started nothing");
    assert.ok(!(await f.log()).includes("OVERLAP"));
    await rm(join(f.dir, "latch"));
    await Promise.all([a, b, c]);
    const log = await f.log();
    assert.ok(!log.includes("OVERLAP"), "two statements ran at once");
    const lastA = log.findLastIndex((l) => l.includes('"run_a"'));
    const firstB = log.findIndex((l) => l.includes("u_run_b") && l.includes("SELECT"));
    assert.ok(lastA >= 0 && lastA < firstB, "the second create starts after the first one ended");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("every create and drop holds the database lock (one psql session) around its statements and releases it after success and after failure", { timeout: 30_000 }, async () => {
  const f = await fake();
  try {
    await createRunDatabase(f.slot, { name: "run_a" });
    let log = await f.log();
    assert.equal(log[0], "LOCK");
    assert.equal(log.at(-1), "UNLOCK");
    assert.equal(log.filter((l) => l === "LOCK").length, 1, "one lock for the whole create");
    assert.ok(log.slice(1, -1).every((l) => !/^(UN)?LOCK$/.test(l)) && log.length > 4, "all statements run between lock and unlock");
    await f.set("log", "");
    await f.set("fail.on", "CREATE DATABASE");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_b" }), code("DB_FAILED"));
    log = await f.log();
    assert.equal(log[0], "LOCK");
    assert.match(log.at(-2) ?? "", /DROP ROLE IF EXISTS "u_run_b"/, "the cleanup runs while the lock is held");
    assert.equal(log.at(-1), "UNLOCK", "released after a failure");
    await f.set("fail.on", "");
    await f.set("log", "");
    await dropRunDatabase(f.slot, "run_c");
    log = await f.log();
    assert.deepEqual([log[0], log.at(-1), log.length], ["LOCK", "UNLOCK", 3]);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("the docker name filter has its dots escaped, and only a container with exactly the slot's name counts", async () => {
  const f = await fake();
  try {
    await createRunDatabase(f.slot, { name: "run_a" });
    const args = (await readFile(join(f.dir, "ps.args"), "utf8")).split("\n").find(Boolean) ?? "";
    assert.ok(args.includes("name=^kiln\\.p\\.s\\.db$"), args);
    // A name that only a wildcard dot would match is not the slot's container.
    await f.set("ps.out", "kiln-p-s-db|running\nkiln.pXsXdb|running\n");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_b" }), code("INVALID_SPEC"));
    // The right container among others is found, with its own state.
    await f.set("ps.out", "kiln-p-s-db|running\nkiln.p.s.db|exited\n");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_b" }), code("DB_FAILED"));
    await f.set("ps.out", "kiln-p-s-db|exited\nkiln.p.s.db|running\n");
    assert.equal((await createRunDatabase(f.slot, { name: "run_b" })).name, "run_b");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

// L113: the limit of the lock, pinned. A lock session that ends after it was taken is not noticed, and the create goes on.
test("a lock session that dies after the lock was taken is not detected (what the lock does not prove)", async () => {
  const f = await fake();
  try {
    await f.set("lock.die", "");
    const db = await createRunDatabase(f.slot, { name: "run_a" });
    assert.equal(db.name, "run_a", "the create succeeded without the lock, silently");
    const log = await f.log();
    assert.ok(log.includes("LOCK_LOST") && log.some((l) => l.includes("CREATE DATABASE")), "statements ran after the lock was lost");
    assert.match(DB_LOCK_NOT_PROVED, /loss is not detected: a second holder takes the lock while the first create or drop is still running, and the first finishes without an error/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

// Killing the docker client does not stop psql in the container, so a waiter that timed out would still take the lock later.
// The server has to give up at the same time as the client: the script sets lock_timeout to the same value.
test("the lock session asks the server to give up after the same time as the client (lock_timeout)", { timeout: 30_000 }, async () => {
  const f = await fake();
  try {
    const lock = await holdDbLock(f.slot.db, 4321);
    await lock.release();
    assert.match(await readFile(join(f.dir, "lock.first"), "utf8"), /^SET lock_timeout = 4321; SELECT pg_advisory_lock\(\d+\);$/m);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

// Issue #122, criterion 3. The engine never restarts the DB container; a database that is starting, whether after an operator's
// docker start or after postgres restarted itself, answers psql with an error before any statement runs, which is DB_FAILED
// (infra), and the caller's retry covers it. Docker reports such a container as "running" while postgres says "the database
// system is starting up". Nothing is created or dropped half-way.
test("a database that is still starting up is DB_FAILED, an infra error, and leaves nothing half made", async () => {
  const f = await fake();
  try {
    await f.set("fail.err", "psql: error: connection to server on socket \"/run/postgresql/.s.PGSQL.5432\" failed: FATAL:  the database system is starting up\n");
    for (const [what, fn] of [["create", () => createRunDatabase(f.slot, { name: "run_s" })], ["drop", () => dropRunDatabase(f.slot, "run_s")]] as const) {
      await f.set("fail.on", what === "create" ? "SELECT (SELECT count" : "DROP DATABASE");
      await assert.rejects(fn(), (e: Error) => (e as { code?: string }).code === "DB_FAILED" && /starting up/.test(e.message), what);
    }
    assert.equal(classifyWorkspaceError("DB_FAILED"), "infra");
    const log = (await f.log()).join("\n");
    assert.ok(!/CREATE ROLE|CREATE DATABASE/.test(log), "no create statement ran against a database that is starting");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
