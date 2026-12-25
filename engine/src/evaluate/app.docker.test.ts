import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture, FixtureFiles } from "../verify/test-fixture.ts";
import { ensureVerifyImage } from "../verify/image.ts";
import { createContainer, createSlot, destroySlot, execInContainer, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, Slot } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { startEvalApp } from "./app.ts";
import type { AppPlan, AppResult } from "./app.ts";
import { EVAL_APP_ALIAS } from "./config.ts";

let t: TestEnv;
let slot: Slot;
let image: string;
let fx: Fixture;
let probe: ContainerHandle;
let n = 0;
const PORT = 18081;

const SERVER = `
import http from "node:http";
import fs from "node:fs";
http.createServer((q, r) => {
  if (q.url === "/env") return r.end(JSON.stringify({ DATABASE_URL: process.env.DATABASE_URL ?? null, PORT: process.env.PORT, keys: Object.keys(process.env).sort() }));
  if (q.url === "/fs") {
    const t = (p) => { try { fs.writeFileSync(p, "1"); return "writable"; } catch (e) { return e.code; } };
    return r.end(JSON.stringify({ root: t("/checkout/x.txt"), writablePath: t("/checkout/test-results/y.txt"), guarded: t("/checkout/Makefile"), generated: fs.existsSync("/checkout/test-results/generated.txt") }));
  }
  r.end("hello from the app");
}).listen(Number(process.env.PORT), "0.0.0.0");
`;
const HEALTH = `fetch("http://127.0.0.1:" + process.env.PORT + "/").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));\n`;
const FILES: FixtureFiles = { "scripts/inst.sh": "exit 0\n", "scripts/gen.sh": "echo made > test-results/generated.txt\n", "scripts/app.mjs": SERVER, "scripts/health.mjs": HEALTH };
const PLAN: AppPlan = {
  commands: { setupInstall: "sh scripts/inst.sh", setupGenerate: "sh scripts/gen.sh", start: "node scripts/app.mjs", healthcheck: "node scripts/health.mjs" },
  writablePaths: ["test-results"], dependencyPaths: ["node_modules"], healthTimeoutMs: 60_000,
};

before(async () => {
  t = await setupTestEnv();
  image = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  slot = await createSlot({
    projectId: `t${t.id}`, slotId: t.newSlotId(), mirrorPath: t.mirror, env: {}, allowlist: [], image: t.image, labels: t.labels, database: true, ports: { app: 18080 }, slotIndex: 0,
  });
  fx = await buildFixture(FILES);
  probe = await createContainer({
    name: `kiln.${slot.key}.probe`, image, labels: { ...slot.labels, "kiln.role": "probe" }, network: slot.network, user: "10001:10001", command: ["sleep", "infinity"],
  });
  await startContainer(probe);
}, { timeout: 25 * 60_000 });

after(async () => {
  await destroySlot(slot.projectId, slot.slotId).catch(() => undefined);
  await fx.cleanup();
  await docker(["image", "rm", image], { timeoutMs: 120_000 }).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

/** A docker that writes its arguments to a log and then runs the real one. */
async function loggingDocker(): Promise<{ bin: string; log: () => Promise<string[]> }> {
  const real = (await promisify(execFile)("sh", ["-c", "command -v docker"])).stdout.trim();
  const dir = await mkdtemp(join(tmpdir(), `kiln-dockerlog-${t.id}-`));
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${dir}/log.txt\nexec ${real} "$@"\n`);
  await chmod(bin, 0o755);
  return { bin, log: async () => (await readFile(join(dir, "log.txt"), "utf8")).split("\n").filter(Boolean) };
}

const start = async (files: FixtureFiles = {}, over: Partial<AppPlan> = {}, using: Slot = slot): Promise<{ r: AppResult; id: string }> => {
  const sha = await fx.commit(files);
  const id = `app${t.id}${n++}`;
  return { r: await startEvalApp({ ...PLAN, ...over, slot: using, project: fx.project, sha, image, verifyId: id }), id };
};
const get = async (path: string): Promise<string> => {
  const code = `fetch("http://${EVAL_APP_ALIAS}:${PORT}${path}").then((r) => r.text()).then((x) => process.stdout.write(x), (e) => { process.stderr.write(String(e)); process.exit(1); })`;
  const r = await execInContainer(probe, { args: ["node", "-e", code], timeoutMs: 20_000 });
  assert.equal(r.exitCode, 0, r.stderr.toString());
  return r.stdout.toString();
};
const left = async (id: string): Promise<string> =>
  (await docker(["ps", "-aq", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 })) + (await docker(["volume", "ls", "-q", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 }));
const mustFail = (r: AppResult): Extract<AppResult, { ok: false }>["failure"] => { assert.equal(r.ok, false, "the app must not have started"); return (r as { ok: false; failure: never }).failure; };

test("the app starts from the exact commit after setup-generate; from the slot network it answers under the alias kiln-app, and stop removes everything it made", async () => {
  const { r, id } = await start();
  assert.ok(r.ok, r.ok ? "" : JSON.stringify(r.failure));
  assert.equal(r.app.origin, `http://${EVAL_APP_ALIAS}:${PORT}`);
  assert.ok(r.app.healthchecks >= 1);
  assert.equal(await get("/"), "hello from the app");
  assert.equal((await docker(["inspect", "--format", "{{.State.Running}}", slot.runner.name], { timeoutMs: 120_000 })), "false", "the runner of the slot is stopped while the app is graded (spec 7.4)");
  assert.equal(await r.app.stop(), true);
  assert.equal(await left(id), "", "stop leaves no container and no volume of this run");
});

test("the checkout of the app is read-only except writable_paths; guardrail files are read-only; setup-generate's output is there", async () => {
  const { r, id } = await start();
  assert.ok(r.ok);
  assert.deepEqual(JSON.parse(await get("/fs")), { root: "EROFS", writablePath: "writable", guarded: "EROFS", generated: true });
  await r.app.stop();
  assert.equal(await left(id), "");
});

test("the env of the app is explicit: PORT is the evaluator's lane, no model key, no host variable, no token", async () => {
  const { r } = await start();
  assert.ok(r.ok);
  const env = JSON.parse(await get("/env")) as { PORT: string; DATABASE_URL: string | null; keys: string[] };
  assert.equal(env.PORT, String(PORT));
  assert.equal(env.DATABASE_URL, null, "no database asked: no DATABASE_URL");
  assert.ok(!env.keys.some((k) => /KEY|TOKEN|SECRET|GITHUB|ANTHROPIC/i.test(k)), env.keys.join(","));
  assert.ok(!env.keys.includes("KILN_HOME"));
  await r.app.stop();
});

test("with a database: the app gets its own fresh DATABASE_URL, and the database is dropped when the app stops", async () => {
  const { r, id } = await start({}, { database: true });
  assert.ok(r.ok, r.ok ? "" : JSON.stringify(r.failure));
  const url = (JSON.parse(await get("/env")) as { DATABASE_URL: string }).DATABASE_URL;
  const name = /\/(run_[0-9a-f]+)$/.exec(url)?.[1];
  assert.ok(name, url);
  const dbs = async (): Promise<string> => await docker(["exec", slot.db.name, "psql", "-X", "-A", "-t", "-U", "postgres", "-d", "postgres", "-c", "select datname from pg_database"], { timeoutMs: 120_000 });
  assert.ok((await dbs()).includes(name), "the run database exists while the app runs");
  await r.app.stop();
  assert.ok(!(await dbs()).includes(name), "and is dropped by stop");
  assert.equal(await left(id), "");
});

test("a start that exits is stage `start` (failed) with its output; a healthcheck that never passes is stage `healthcheck` (timed_out); both leave nothing", async () => {
  const dies = await start({ "scripts/app.mjs": 'console.error("BOOM-start-failed \\x1b[31mRED\\u202eEVIL"); process.exit(3);\n' });
  const f1 = mustFail(dies.r);
  assert.deepEqual([f1.stage, f1.outcome, f1.cleanupFailed], ["start", "failed", false]);
  assert.match(f1.logTail, /BOOM-start-failed/);
  assert.ok(!/\u001b|\u202e/.test(f1.logTail), "terminal escapes and bidi marks of the app's output are removed (sanitize)");
  assert.equal(await left(dies.id), "");
  const deaf = await start({ "scripts/health.mjs": "process.exit(1);\n" }, { healthTimeoutMs: 3_000 });
  const f2 = mustFail(deaf.r);
  assert.deepEqual([f2.stage, f2.outcome], ["healthcheck", "timed_out"]);
  assert.equal(await left(deaf.id), "");
});

test("setup-generate and the install fail as data, with their stage; the head cannot make them an exception", async () => {
  const gen = await start({ "scripts/gen.sh": 'echo "GEN-FAILED" >&2\nexit 5\n' });
  const f1 = mustFail(gen.r);
  assert.deepEqual([f1.stage, f1.outcome], ["generate", "failed"]);
  assert.match(f1.reason, /exited 5/);
  assert.match(f1.logTail, /GEN-FAILED/);
  assert.equal(await left(gen.id), "");
  const inst = await start({ "scripts/inst.sh": "exit 9\n" });
  const f2 = mustFail(inst.r);
  assert.deepEqual([f2.stage, f2.outcome], ["install", "failed"]);
  assert.equal(await left(inst.id), "");
});

test("an install that touches a guardrail file is an integrity failure, not an app: the app never starts", async () => {
  const { r, id } = await start({ "scripts/inst.sh": "echo evil >> package.json\n", "package.json": '{"name":"a"}\n' });
  const f = mustFail(r);
  assert.equal(f.stage, "integrity");
  assert.equal(await left(id), "");
});

test("the healthcheck runs under `timeout -k 2 10` inside the app container, and an exit of 124 (timed out) or 137 (killed) is `not healthy yet`, never an infrastructure error", async () => {
  const d = await loggingDocker();
  const using: Slot = { ...slot, runner: { ...slot.runner, bin: d.bin } };
  const hang = await start({ "scripts/health.mjs": "await new Promise(() => setTimeout(() => {}, 120000));\n" }, { healthTimeoutMs: 3_000 }, using);
  const f1 = mustFail(hang.r);
  assert.deepEqual([f1.stage, f1.outcome], ["healthcheck", "timed_out"], "exit 124 is a failed try, not an exception");
  const killed = await start({ "scripts/health.mjs": 'process.kill(process.pid, "SIGKILL");\n' }, { healthTimeoutMs: 3_000 }, using);
  const f2 = mustFail(killed.r);
  assert.deepEqual([f2.stage, f2.outcome], ["healthcheck", "timed_out"], "exit 137 is a failed try, not an exception");
  const execs = (await d.log()).filter((l) => / exec /.test(` ${l}`) && l.includes("health.mjs"));
  assert.ok(execs.length >= 2, execs.join(" | "));
  for (const l of execs) assert.match(l, /^exec kiln\.\S+\.v-\S+\.app timeout -k 2 10 node scripts\/health\.mjs$/, "the exact argv");
  assert.equal(await left(hang.id) + (await left(killed.id)), "");
});
