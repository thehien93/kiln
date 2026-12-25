import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { cleanupVerify, runDatabaseName } from "./docker-run.ts";
import { createRunDatabase } from "../workspace/index.ts";
import { VerifyInfraError, VerifyInputError } from "./errors.ts";
import { setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";

let withDb: VerifyEnv;
let noDb: VerifyEnv;
before(async () => {
  withDb = await setupVerifyEnv({}, { database: true });
  noDb = await setupVerifyEnv();
}, { timeout: 25 * 60_000 });
after(async () => {
  const ids = [withDb.t.id, noDb.t.id];
  await withDb.cleanup();
  await noDb.cleanup();
  for (const id of ids) assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

const labelled = async (id: string): Promise<string> => (await docker(["ps", "-aq", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 })) + (await docker(["volume", "ls", "-q", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 }));
const databases = async (e: VerifyEnv): Promise<string[]> =>
  (await docker(["exec", e.slot.db.name, "psql", "-X", "-A", "-t", "-U", "postgres", "-d", "postgres", "-c", "select datname from pg_database order by 1"], { timeoutMs: 120_000 })).split("\n").filter(Boolean);

/** A verify script that prints what it sees and fails, so the log shows it (a passing run keeps no log). */
const PRINT = [
  'echo "URL=${DATABASE_URL-unset}"', 'echo "PROXY=${HTTPS_PROXY-unset}"', 'echo "NET=$(ls /sys/class/net | grep -vx lo | head -1)"',
  `node -e "const s=require('net').connect(5432,'db');s.on('connect',()=>{console.log('DBREACH=yes');process.exit(0)});s.on('error',()=>{console.log('DBREACH=no');process.exit(0)});setTimeout(()=>process.exit(0),5000)"`, "exit 1",
].join("\n") + "\n";

async function printRun(e: VerifyEnv, over: Record<string, unknown> = {}): Promise<string> {
  const sha = await e.withScript("print", PRINT);
  const r = await e.run({ sha, commands: { setupInstall: "true", verify: "sh scripts/print.sh" }, ...over });
  assert.equal(r.outcome, "failed");
  return r.logTail;
}

describe("a fresh database for each grading run (W2-04 API)", () => {
  test("rule database-env: verify gets its own DATABASE_URL, reaches the db alias, and has no proxy variables (egress to the internet is not checked here)", async () => {
    const log = await printRun(withDb, { database: true });
    assert.match(log, /URL=postgres:\/\/u_run_[0-9a-f]+:[0-9a-f]+@db:5432\/run_[0-9a-f]+/);
    assert.match(log, /DBREACH=yes/);
    assert.match(log, /PROXY=unset/);
  });

  test("two runs get two different databases, and both are dropped when the run ends", async () => {
    const urls = [await printRun(withDb, { database: true }), await printRun(withDb, { database: true })].map((l) => /\/(run_[0-9a-f]+)/.exec(l)?.[1]);
    assert.ok(urls[0] && urls[1] && urls[0] !== urls[1]);
    const left = (await databases(withDb)).filter((d) => d.startsWith("run_") && d !== "runner");
    assert.deepEqual(left, [], "no run database survives its run");
  });

  test("the run database is named from the verify id, and cleanupVerify with the slot drops it when the engine died without its undo steps", async () => {
    const id = "db-name-0001";
    const log = await printRun(withDb, { database: true, verifyId: id });
    assert.ok(log.includes(`/${runDatabaseName(id)}`), log);
    const left = "db-left-0001";
    await createRunDatabase(withDb.slot, { name: runDatabaseName(left) });
    assert.ok((await databases(withDb)).includes(runDatabaseName(left)), "the database of the dead run exists");
    await cleanupVerify(left, { slot: withDb.slot });
    assert.ok(!(await databases(withDb)).includes(runDatabaseName(left)), "cleanupVerify dropped it");
    await cleanupVerify(left, { slot: withDb.slot });
  });

  test("without `database` there is no DATABASE_URL and no network at all", async () => {
    const log = await printRun(withDb);
    assert.match(log, /URL=unset/);
    assert.match(log, /NET=\n|NET=$/m);
    assert.match(log, /DBREACH=no/);
  });

  test("`database: true` on a slot without a DB service is the caller's mistake (config), not infra and not a failed grade; nothing is left", async () => {
    const sha = await noDb.withScript("print", PRINT);
    const id = "cfg-no-db-slot";
    await assert.rejects(noDb.run({ sha, database: true, verifyId: id, commands: { setupInstall: "true", verify: "sh scripts/print.sh" } }), (err: unknown) => err instanceof VerifyInputError && /no database container/.test(err.message));
    assert.equal(await labelled(id), "");
  });

  test("a stopped DB container is an infrastructure error, never a failed grade", async () => {
    const id = "infra-db-stopped";
    await docker(["stop", withDb.slot.db.name], { timeoutMs: 120_000 });
    try {
      const sha = await withDb.withScript("print", PRINT);
      await assert.rejects(withDb.run({ sha, database: true, verifyId: id, commands: { setupInstall: "true", verify: "sh scripts/print.sh" } }), (err: unknown) => err instanceof VerifyInfraError && err.step === "database" && !err.cleanupFailed);
      assert.equal(await labelled(id), "");
    } finally {
      await docker(["start", withDb.slot.db.name], { timeoutMs: 120_000 });
    }
  });
});
