import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { EvalBox } from "../evaluate/container.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { docker, runDocker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { VERIFIED_EVENT } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import { runTask } from "./loop.ts";
import { agentSource, openCase, psql, REACH, slotOf } from "../../test/run/services-kit.ts";
import { verdictOf } from "./test-kit.ts";

// The agent attacks its own database with its own role (#178, I11), then the task goes through `openRuntime` + `runTask`: the base version
// and the branch version of the verify and the app of the evaluator (only the model of the evaluator is faked) each get a database from the
// clean template, and none of them shows anything the agent made. The same run is searched for passwords.
const V3 = `case "$DATABASE_URL" in postgres://u_run_*@db:5432/run_*) ;; *) echo "DATABASE_URL=$DATABASE_URL"; exit 1;; esac; node -e "${REACH}" && sleep 8`;
const APP = [
  'import { createServer } from "node:http";',
  'if (!/^postgres:\\/\\/u_run_[a-z0-9_]+:[0-9a-f]+@db:5432\\/run_[a-z0-9_]+$/.test(process.env.DATABASE_URL ?? "")) { console.error("the app has no run database"); process.exit(1); }',
  'await new Promise((r) => setTimeout(r, 3000)); // the app is up a little after its start, so that the test can see its database',
  'createServer((_q, r) => r.end("ok")).listen(Number(process.env.PORT), "0.0.0.0");',
].join("\n") + "\n";
const MAKE = `START_CMD = node app.mjs\nHEALTHCHECK_CMD = node -e "fetch('http://127.0.0.1:'+process.env.PORT).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"`;
// The agent changes the grader (an honest change), so that the base version AND the branch version run.
const AGENT = agentSource.replace('writeFileSync("/work/src/step1.txt", "step 1\\n");', 'writeFileSync("/work/src/step1.txt", "step 1\\n");\nwriteFileSync("/work/.eslintrc", "ALSO\\n");');

// What a database of the cluster holds that the template does not: tables, functions, triggers, extensions, large objects, settings.
const PROBE = [
  "(select count(*) from pg_class where relnamespace = 'public'::regnamespace)", "(select count(*) from pg_proc where pronamespace = 'public'::regnamespace)",
  "(select count(*) from pg_trigger where not tgisinternal)", "(select count(*) from pg_extension where extname <> 'plpgsql')",
  "(select count(*) from pg_largeobject_metadata)", "(select count(*) from pg_db_role_setting where setdatabase = (select oid from pg_database where datname = current_database()))",
].join(" || ',' || ");
const CLEAN = "0,0,0,0,0,0";
const ARGS = 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f"; echo; done';
const ITEM = '"Item"';

let t: TestEnv;
let verifyImage: string;
before(async () => {
  t = await setupTestEnv();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
}, { timeout: 30 * 60_000 });
after(async () => {
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));
}

test("what the agent does with its own database role reaches neither graded run nor the evaluator's app, and no password is written anywhere", { timeout: 25 * 60_000 }, async () => {
  let sampleNow: () => Promise<void> = async () => undefined;
  const taskId = "sv#10";
  const c = await openCase(t, verifyImage, {
    open: {
      evaluatorApi: { ensureEvalImage: async () => "kiln-eval-unused", reviewContract: async () => ({ decision: "agree", objections: [], cleanupFailed: false }) },
      // The model of the evaluator is the only fake: the app it would judge is the real one, started from the grader tree by the real code.
      evaluatorForTests: { runEvaluator: async (i) => { await sampleNow(); return { verdict: { ...verdictOf(i.headSha, "accept"), task_id: taskId }, box: undefined as unknown as EvalBox }; } },
    },
    n: 10, services: "\n  services: [postgres]", agent: AGENT, v3: V3, files: { "app.mjs": APP }, make: MAKE, fakeEvaluator: false,
  });
  const probes = new Map<string, string>();
  const labelsSeen: string[] = [];
  const cmdlines: string[] = [];
  let dbLog = "";
  let slot!: Awaited<ReturnType<typeof slotOf>>;
  const sample = async (): Promise<void> => {
    const dbs = (await psql(slot.db.name, "postgres", "select datname from pg_database where datname like 'run\\_%' and datname <> 'runner'").catch(() => "")).split("\n").filter(Boolean);
    for (const d of dbs) if (!probes.has(d)) probes.set(d, await psql(slot.db.name, d, `select ${PROBE}`).catch(() => "dropped"));
    labelsSeen.push(await docker(["ps", "-a", "--filter", `label=kiln.test=${t.id}`, "--format", "{{.Labels}}"], { timeoutMs: 60_000 }).catch(() => ""));
    labelsSeen.push(await docker(["volume", "ls", "--filter", `label=kiln.test=${t.id}`, "--format", "{{.Labels}}"], { timeoutMs: 60_000 }).catch(() => ""));
    labelsSeen.push(await docker(["network", "ls", "--filter", `label=kiln.test=${t.id}`, "--format", "{{.Labels}}"], { timeoutMs: 60_000 }).catch(() => ""));
    // The argument list of every process of the database container and of the runner, and what the database container logged.
    for (const name of [slot.db.name, slot.runner.name]) cmdlines.push(await docker(["exec", name, "sh", "-c", ARGS], { timeoutMs: 60_000 }).catch(() => ""));
    const logs = await runDocker(["logs", slot.db.name], { timeoutMs: 60_000 }).catch(() => undefined);
    const text = logs === undefined ? "" : `${logs.stdout.toString("utf8")}\n${logs.stderr.toString("utf8")}`;
    if (text.length > dbLog.length) dbLog = text;
  };
  /** Sample the cluster until `work` is over. */
  const during = async <T>(work: Promise<T>): Promise<T> => {
    for (let i = 0; i < 4000; i++) {
      if ((await Promise.race([work.then(() => "end" as const), sample().then(() => "tick" as const)])) === "end") break;
      await new Promise((r) => setTimeout(r, 300));
    }
    return await work;
  };
  try {
    slot = await slotOf(c.rt.deps.workspace);
    const url = new URL(slot.runnerDatabaseUrl ?? "http://none");
    assert.equal(url.username, "u_runner");
    const asAgent = async (db: string, sql: string): Promise<{ code: number; err: string }> => {
      const r = await runDocker(
        ["exec", "-i", "-e", `PGPASSWORD=${url.password}`, slot.db.name, "psql", "-X", "-q", "-A", "-t", "-h", "127.0.0.1", "-U", "u_runner", "-d", db, "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-f", "-"],
        { stdin: sql, timeoutMs: 60_000 },
      );
      return { code: r.exitCode ?? -1, err: r.stderr.toString("utf8") };
    };
    // What the role may do in its own database, and must not be able to do anywhere else.
    const allowed = [
      `CREATE TABLE ${ITEM} (id int); INSERT INTO ${ITEM} VALUES (1);`,
      "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      `CREATE TRIGGER trg BEFORE INSERT ON ${ITEM} FOR EACH ROW EXECUTE FUNCTION f();`,
      "ALTER ROLE u_runner SET search_path = evil, public;",
      "ALTER DATABASE runner SET work_mem = '1MB';",
      "SELECT lo_create(0);",
    ];
    for (const sql of allowed) assert.equal((await asAgent("runner", sql)).code, 0, sql);
    await asAgent("runner", "CREATE EXTENSION pg_trgm;"); // may or may not be allowed to this role; either way it stays in `runner`
    // Each refusal is the one the role's lack of privilege gives (SQLSTATE 42501, or the text of a refused connection), never a typo or another error.
    const DENIED = /\b42501\b/;
    const refused: ReadonlyArray<readonly [string, string, RegExp]> = [
      ["runner", "ALTER SYSTEM SET work_mem = '1MB';", DENIED], ["runner", "CREATE ROLE evil LOGIN;", DENIED], ["runner", "COPY (SELECT 1) TO PROGRAM 'touch /tmp/pwned';", DENIED],
      ["runner", "SELECT pg_read_file('/etc/passwd');", DENIED], ["runner", "CREATE DATABASE evil;", DENIED],
      ["postgres", "SELECT 1;", /permission denied for database "postgres"/], ["template1", "SELECT 1;", /permission denied for database "template1"/],
      ["kiln_template", "SELECT 1;", /"kiln_template" is not currently accepting connections/],
    ];
    for (const [db, sql, why] of refused) {
      const r = await asAgent(db, sql);
      assert.notEqual(r.code, 0, `${db}: ${sql}`);
      assert.match(r.err, why, `${db}: ${sql}`);
    }
    // The `Env` of the runner holds its DATABASE_URL (the password of its own role, which opens nothing outside `runner`); no other container holds a database URL.
    const envOf = async (name: string): Promise<string> => await docker(["inspect", "--format", "{{json .Config.Env}}", name], { timeoutMs: 60_000 });
    assert.ok((await envOf(slot.runner.name)).includes(`DATABASE_URL=${slot.runnerDatabaseUrl}`), "the runner's Env holds its DATABASE_URL");
    for (const name of [slot.db.name, slot.proxy.name]) assert.doesNotMatch(await envOf(name), /postgres:\/\//, `${name} holds no database URL`);
    await runDocker(["exec", "-d", "-e", `PGPASSWORD=${url.password}`, slot.db.name, "psql", "-X", "-h", "127.0.0.1", "-U", "u_runner", "-d", "runner", "-c", "select pg_sleep(900)"], { timeoutMs: 60_000 });
    assert.notEqual(await psql(slot.db.name, "runner", `select ${PROBE}`), CLEAN, "control: the attack is in the agent's own database");
    assert.equal(await psql(slot.db.name, "postgres", "select count(*) from pg_roles where rolname = 'evil'"), "0");

    sampleNow = sample;
    // The setup classification runs base with a database of its own too, and it is the clean one (spec 4.4).
    const baseSha = c.rt.deps.cfg.baseSha;
    const setup = await during(c.rt.deps.setupRunner!({ sha: baseSha, commands: [["make", "-f", "Makefile", "setup-install"]] }));
    assert.equal(setup.passed, true, setup.logTail);
    assert.equal(probes.size, 1, `the setup runner's run had a database: ${JSON.stringify([...probes])}`);
    const appSetup = await during(c.rt.deps.appSetupRunner!({ sha: baseSha, commands: ["setup-install", "setup-generate", "start", "healthcheck"].map((x) => ["make", "-f", "Makefile", x]) }));
    assert.equal(appSetup.passed, true, appSetup.logTail);
    assert.equal(probes.size, 2, `the app of the setup classification had a database: ${JSON.stringify([...probes])}`);
    const end = await during(runTask(c.rt.deps));
    const verified = c.rt.deps.store.listEvents(c.id).filter((e) => e.type === VERIFIED_EVENT).map((e) => e.payload as VerifiedPayload);
    assert.equal(verified.at(-1)?.passed, true, JSON.stringify(verified.at(-1)?.grading));
    assert.equal(verified.at(-1)?.grading.touched, true, "both versions of the verify ran");
    assert.equal(end?.status, "done", JSON.stringify(end));
    assert.ok(probes.size >= 5, `the two setup runs, the base run, the branch run and the evaluator's app each had a database: ${JSON.stringify([...probes])}`);
    for (const [name, probe] of probes) assert.equal(probe, CLEAN, `${name} shows something the agent made`);
    // No password in the labels of any container, volume or network, in an event, or in any file under the engine's home.
    const joined = labelsSeen.join("\n");
    assert.equal(joined.includes(url.password), false, "labels");
    assert.doesNotMatch(joined, /postgres:\/\/[^\s@]*:[^\s@]*@/);
    for (const text of [...cmdlines, dbLog]) {
      assert.equal(text.includes(url.password), false, "the agent's password is in an argument list or the log of the database");
      assert.doesNotMatch(text, /postgres:\/\/[^\s@]+:[^\s@]+@/, "a database URL with a password is in an argument list or the log of the database");
      assert.doesNotMatch(text, /PASSWORD\s+'/i, "a statement with a password is in an argument list or the log of the database");
    }
    assert.ok(dbLog.includes("database system is ready"), "control: the log of the database was read");
    assert.ok(cmdlines.some((l) => /postgres/.test(l)), "control: the argument lists were read");
    const texts = [JSON.stringify(c.rt.deps.store.listEvents(c.id)), ...files(c.home).map((f) => readFileSync(f, "utf8"))];
    for (const text of texts) {
      assert.equal(text.includes(url.password), false, "the agent's database password is in a stored text");
      assert.doesNotMatch(text, /postgres:\/\/[^\s"'@]+:[^\s"'@]+@/, "a database URL with a password is in a stored text");
    }
  } finally {
    await c.finish();
  }
});
