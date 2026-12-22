import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyWorkspaceError, createRunDatabase, dropRunDatabase, openSlot } from "../../src/workspace/index.ts";
import type { Slot } from "../../src/workspace/index.ts";

// A fake docker that answers `ps` from files and records every psql script it receives on `exec`.
interface Fake { dir: string; slot: Slot; log: () => Promise<string[]>; set: (file: string, text: string) => Promise<void> }

async function fake(): Promise<Fake> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-dbfake-"));
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh
D=${dir}
case "$1" in
  ps) [ -f "$D/ps.exit" ] && exit "$(cat "$D/ps.exit")"; cat "$D/ps.out"; exit 0;;
  exec)
    mkdir "$D/busy" 2>/dev/null || echo OVERLAP >> "$D/log"
    in=$(cat)
    echo "$in" | tr '\\n' ' ' >> "$D/log"; echo >> "$D/log"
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
  await set("ps.out", "running\n");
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
      await f.set("ps.out", state + "\n");
      await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("DB_FAILED"), state);
    }
    await f.set("ps.exit", "1");
    await assert.rejects(createRunDatabase(f.slot, { name: "run_a" }), code("DB_FAILED"), "docker not answering");
    assert.deepEqual(await f.log(), [], "no statement ran in any of these states");
    await rm(join(f.dir, "ps.exit"));
    await f.set("ps.out", "running\n");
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

test("creates and drops of one slot never overlap (per-slot serialization)", async () => {
  const f = await fake();
  try {
    const a = createRunDatabase(f.slot, { name: "run_a" });
    const b = createRunDatabase(f.slot, { name: "run_b" });
    const c = dropRunDatabase(f.slot, "run_c");
    await Promise.all([a, b, c]);
    const log = await f.log();
    assert.ok(!log.includes("OVERLAP"), "two statements ran at once");
    const first = log.findIndex((l) => l.includes('"u_run_a"') && l.includes("CREATE ROLE"));
    const lastA = log.findLastIndex((l) => l.includes('"run_a"'));
    const firstB = log.findIndex((l) => l.includes("u_run_b") && l.includes("SELECT"));
    assert.ok(first >= 0 && lastA < firstB, "the second create starts after the first one ended");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

// Issue #122, criterion 3. The engine never starts or restarts the DB container of a slot after it is created (startDb waits for it;
// nothing else calls `docker start` on it, and the DB container is never the target of execInContainer, which would restart it), so
// a create or drop on a starting database can only come from outside. Docker reports such a container as "running", and postgres
// then answers "the database system is starting up": that is an infrastructure fault (DB_FAILED), never a verdict and never a
// wrong database state. Nothing is created or dropped half-way, and the caller's infra retry may try again.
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
