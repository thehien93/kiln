import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { queued } from "../scheduler/testkit.ts";
import { loadProject } from "../contract/index.ts";
import { KIT_DIR, loadGuardrailPaths } from "../guardrails/index.ts";
import type { FinalizePort } from "../run/finalize.ts";
import type { SignalHost } from "../start/signals.ts";
import { Store, StoreError, listEngineEvents } from "../store/index.ts";
import { runCli } from "./commands.ts";
import { UNSUPPORTED_REPO } from "../run/supported-repo.ts";
import { startProblems } from "./start.ts";
import type { StartSeams } from "./start.ts";
import { taskFileOf } from "../start/task-runner.ts";

const YAML = (extra = "") => `kiln: 1
id: krun
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
${extra}`;
const ENV = { ANTHROPIC_API_KEY: "k-0123456789", KILN_HOME: "" };

function fixture(yaml = YAML()) {
  const dir = mkdtempSync(join(tmpdir(), "kiln-start-cli-"));
  mkdirSync(join(dir, "project", ".kiln"), { recursive: true });
  writeFileSync(join(dir, "project", ".kiln", "project.yaml"), yaml);
  writeFileSync(join(dir, "project", "package.json"), "{}\n");
  const handlers: Record<string, () => void> = {};
  const host: SignalHost = { on: (s, fn) => { handlers[s] = fn; }, off: () => undefined, exit: () => { throw new Error("exit"); } };
  const out: string[] = [];
  const err: string[] = [];
  const run = (seams: StartSeams, env: Record<string, string | undefined> = ENV, ...extra: string[]) =>
    runCli(["start", "--project", join(dir, "project"), "--home", join(dir, "home"), ...extra], { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) }, { env, cwd: dir, clock: () => new Date(), start: { host, tickMs: 5, stopMs: 500, ...seams } });
  return { dir, home: join(dir, "home"), handlers, out, err, run };
}
const until = async (c: () => boolean): Promise<void> => { for (let i = 0; i < 1000 && !c(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(c(), "condition not reached"); };

/** A part of `kiln start` that these tests do not exercise: its Finalize is never asked for. */
const finalizing = { finalizePass: async (): Promise<void> => undefined, finalizeFor: (): FinalizePort => { throw new Error("no Finalize in this test"); } };

test("kiln start composes the engine: parts are built with the process's own pieces, the tick runs, SIGTERM stops it with 0", async () => {
  const f = fixture();
  let ticks = 0;
  let recovered = 0;
  const done = f.run({ buildParts: async (i) => { assert.equal(i.project.id, "krun"); return { ...finalizing, tick: async () => { ticks++; }, recover: async () => { recovered++; } }; } });
  await until(() => ticks >= 2);
  assert.equal(recovered, 1);
  f.handlers["SIGTERM"]!();
  assert.equal(await done, 0, f.err.join(""));
  assert.match(f.out.join(""), /stopped project krun/);
});

const UNSUPPORTED: Record<string, (project: string) => void> = {
  "no manifest": (p) => rmSync(join(p, "package.json")),
  "a manifest only in a subfolder": (p) => { rmSync(join(p, "package.json")); mkdirSync(join(p, "packages", "app"), { recursive: true }); writeFileSync(join(p, "pnpm-workspace.yaml"), "packages: ['packages/*']\n"); writeFileSync(join(p, "packages", "app", "package.json"), "{}\n"); },
  "a Python repo": (p) => { rmSync(join(p, "package.json")); writeFileSync(join(p, "pyproject.toml"), "[project]\nname='a'\n"); writeFileSync(join(p, "app.py"), "print(1)\n"); },
  "an empty repo": (p) => rmSync(join(p, "package.json")),
};
for (const [name, make] of Object.entries(UNSUPPORTED)) {
  test(`kiln start refuses ${name} with the sentence of doctor and run, before the home, the lock or the parts exist`, async () => {
    const f = fixture();
    make(join(f.dir, "project"));
    let built = 0;
    const done = f.run({ buildParts: async () => { built++; return { ...finalizing, tick: async () => undefined, recover: async () => undefined }; } });
    // Without the refusal the engine runs on: the test ends at the first of "the command returned" and "the parts were built", and stops that engine itself.
    const first = await Promise.race([done.then((code) => ({ code })), until(() => built > 0).then(() => ({ code: undefined })).catch(() => ({ code: undefined }))]);
    try {
      assert.equal(first.code, 1, "the start was not refused: the engine began");
      assert.equal(f.err.join(""), `kiln start: ${UNSUPPORTED_REPO}\n`);
      assert.equal(built, 0);
      assert.equal(existsSync(f.home), false);
    } finally {
      f.handlers["SIGTERM"]?.();
      await done;
    }
  });
}

test("without the key the start is refused with the name of the variable, before anything is built or locked", async () => {
  const f = fixture();
  let built = 0;
  const code = await f.run({ buildParts: async () => { built++; return { ...finalizing, tick: async () => undefined, recover: async () => undefined }; } }, {});
  assert.equal(code, 1);
  assert.match(f.err.join(""), /set ANTHROPIC_API_KEY/);
  assert.equal(built, 0, "nothing was built");
  assert.equal(existsSync(f.home), false, "a refused start wrote nothing: no home, no database");
  assert.ok(!f.err.join("").includes("k-0123456789"));
});

test("a project that asks for more than the engine runs at once is refused at the boundary", async () => {
  const f = fixture(YAML("limits: { max_concurrency: 4 }"));
  const code = await f.run({ buildParts: async () => ({ ...finalizing, tick: async () => undefined, recover: async () => undefined }) });
  assert.equal(code, 1);
  assert.match(f.err.join(""), /max_concurrency is 4: this engine runs at most 3/);
});

test("with the real parts and a remote that is not GitHub, the command says so and exits 1", async () => {
  const f = fixture();
  assert.equal(await f.run({}), 1);
  assert.match(f.err.join(""), /kiln start: .*works on a GitHub repository/s);
});

test("a second start on the same home is refused and names the holder", async () => {
  const f = fixture();
  let ticks = 0;
  const parts = { buildParts: async () => ({ ...finalizing, tick: async () => { ticks++; }, recover: async () => undefined }) };
  const first = f.run(parts);
  await until(() => ticks >= 1);
  const second = fixture();
  const code = await runCli(["start", "--project", join(f.dir, "project"), "--home", f.home], { stdout: () => undefined, stderr: (s) => void second.err.push(s) }, { env: ENV, cwd: f.dir, clock: () => new Date(), start: { ...parts, host: { on: () => undefined, off: () => undefined, exit: () => { throw new Error("exit"); } } } });
  assert.equal(code, 1);
  assert.match(second.err.join(""), /project krun is already run by another engine or `kiln run` \(pid \d+ on /);
  f.handlers["SIGTERM"]!();
  assert.equal(await first, 0);
});

const taskYaml = (deps: string[] = []): string => `task_id: "krun#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n${deps.length > 0 ? `depends_on: [${deps.map((d) => JSON.stringify(d)).join(", ")}]\n` : ""}`;
function writeTaskFile(home: string, text: string): void {
  const file = taskFileOf(home, "krun", "krun#1");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
}

// AJ: the guards have a caller in the real entry. Each test below is red when `kiln start` stops passing the gates to the scheduler.
async function dispatchRun(open: boolean, file: string | null = taskYaml()): Promise<{ status: string; kinds: string[] }> {
  const f = fixture();
  mkdirSync(f.home, { recursive: true });
  if (file !== null) writeTaskFile(f.home, file);
  const seed = Store.open(join(f.home, "kiln.sqlite"), { clock: () => new Date() });
  queued(seed, { id: "krun#1", project: "krun", maxRuns: 5 });
  if (open) {
    for (const id of ["krun#a", "krun#b", "krun#c"]) {
      seed.createTask({ id, project: "krun", maxRuns: 1 });
      seed.appendEvent({ taskId: id, type: "task.blocked", payload: { reason: "env_error", failure_class: "env" } });
    }
  }
  seed.close();
  let ticks = 0;
  const done = f.run({ tickMs: 10, buildParts: async () => ({ ...finalizing, tick: async () => { ticks++; }, recover: async () => undefined }) });
  await until(() => ticks >= 4);
  f.handlers["SIGTERM"]!();
  assert.equal(await done, 0, f.err.join(""));
  const store = Store.open(join(f.home, "kiln.sqlite"), { clock: () => new Date() });
  try {
    return { status: store.getTask("krun#1")!.status, kinds: listEngineEvents(store, "krun", 50).events.map((e) => e.kind) };
  } finally {
    store.close();
  }
}

test("through the real entry: a queued task is claimed when nothing stops the project (the control of the next test)", async () => {
  const r = await dispatchRun(false);
  assert.notEqual(r.status, "QUEUED", "the engine dispatched it");
});

test("through the real entry: an open breaker stops the dispatch of its project, and the stop is an engine event", async () => {
  const r = await dispatchRun(true);
  assert.equal(r.status, "QUEUED", "nothing was claimed");
  assert.ok(r.kinds.includes("dispatch.stopped"), r.kinds.join(","));
});

test("through the real entry: the pending Finalize pass of the parts runs after the ticks, and one that fails does not stop the engine", async () => {
  const f = fixture();
  let ticks = 0;
  let passes = 0;
  const done = f.run({ tickMs: 10, buildParts: async () => ({ ...finalizing, tick: async () => { ticks++; }, recover: async () => undefined, finalizePass: async () => { passes++; if (passes === 1) throw new Error("github is down"); } }) });
  try { await until(() => passes >= 3 && ticks >= 3); } finally { f.handlers["SIGTERM"]!(); } // a failed wait must not leave the engine running
  assert.equal(await done, 0, f.err.join(""));
  assert.ok(passes >= 3, "the pass kept running after the first one failed");
});

test("a GitHub remote needs the login of the App as well as its id, key and installation", async () => {
  const project = loadProject(YAML(), { guardrailGlobs: await loadGuardrailPaths(KIT_DIR) });
  assert.equal(startProblems(project, { ANTHROPIC_API_KEY: "k" }, "https://github.com/acme/app").some((p) => /KILN_GITHUB_APP_LOGIN/.test(p)), true);
});

test("a login that is not <slug>[bot] is refused at the start, a right one is not", async () => {
  const project = loadProject(YAML(), { guardrailGlobs: await loadGuardrailPaths(KIT_DIR) });
  const app = { KILN_GITHUB_APP_ID: "1", KILN_GITHUB_APP_KEY_FILE: "/k", KILN_GITHUB_INSTALLATION_ID: "2", ANTHROPIC_API_KEY: "k" };
  const problems = (login: string): string[] => startProblems(project, { ...app, KILN_GITHUB_APP_LOGIN: login }, "https://github.com/acme/app").filter((p) => /<slug>\[bot\]/.test(p));
  assert.equal(problems("kiln-app").length, 1);
  assert.equal(problems("kiln-app[bot]").length, 0);
});

test("through the real entry: once the project lock is lost, the engine makes no slot for a task it claims", async () => {
  const f = fixture();
  mkdirSync(f.home, { recursive: true });
  writeTaskFile(f.home, taskYaml());
  const seed = Store.open(join(f.home, "kiln.sqlite"), { clock: () => new Date() });
  queued(seed, { id: "krun#1", project: "krun", maxRuns: 5 });
  seed.close();
  let ticks = 0;
  const done = f.run({ tickMs: 10, buildParts: async () => ({
    ...finalizing, recover: async () => undefined,
    tick: async () => {
      ticks++;
      if (ticks !== 1) return;
      const other = Store.open(join(f.home, "kiln.sqlite"), { clock: () => new Date() });
      other.transaction((db) => { db.exec("UPDATE locks SET token = token + 1 WHERE task_id = 'slots:krun'"); }); // another engine took the project
      other.close();
    },
  }) });
  await until(() => ticks >= 4);
  f.handlers["SIGTERM"]!();
  await done;
  const store = Store.open(join(f.home, "kiln.sqlite"), { clock: () => new Date() });
  try {
    const text = listEngineEvents(store, "krun", 50).events.map((e) => e.text).join("\n");
    assert.match(text, /project lock is not held/, "the pool refused to make a slot");
  } finally {
    store.close();
  }
});

test("through the real entry: depends_on is read from the task file, so a task waits for what it needs; a task file that cannot be read is an error and the task waits", async () => {
  const unmerged = await dispatchRun(false, taskYaml(["krun#0"]));
  assert.equal(unmerged.status, "QUEUED", "the task ran beside the unmerged task it depends on");
  const missing = await dispatchRun(false, null);
  assert.equal(missing.status, "QUEUED");
  assert.ok(missing.kinds.includes("task.file-unreadable"), missing.kinds.join(","));
});

test("a key file that does not exist is a configuration error, found before anything is written", async () => {
  const f = fixture();
  const code = await f.run({ buildParts: async () => ({ ...finalizing, tick: async () => undefined, recover: async () => undefined }) }, { ...ENV, KILN_GITHUB_APP_KEY_FILE: join(f.dir, "no-such.pem") });
  assert.equal(code, 1);
  assert.match(f.err.join(""), /KILN_GITHUB_APP_KEY_FILE cannot be read/);
  assert.equal(existsSync(f.home), false);
});

// AM / AJ: the survivors of the first review, each red when its line of `kiln start` is removed.
test("through the real entry: the engine renews the project lock, so it stays held when the clock goes far beyond its life", async () => {
  const f = fixture();
  let offset = 0;
  const clock = (): Date => new Date(Date.now() + offset);
  let ticks = 0;
  const done = runCli(["start", "--project", join(f.dir, "project"), "--home", f.home], { stdout: () => undefined, stderr: () => undefined }, { env: ENV, cwd: f.dir, clock, start: { host: { on: (s, fn) => { f.handlers[s] = fn; }, off: () => undefined, exit: () => { throw new Error("exit"); } }, tickMs: 10, lockRenewMs: 10, buildParts: async () => ({ ...finalizing, tick: async () => { ticks++; }, recover: async () => undefined }) } });
  await until(() => ticks >= 2);
  const other = Store.open(join(f.home, "kiln.sqlite"), { clock });
  try {
    const ttl = other.lockTtlMs;
    offset += 2 * ttl; // far beyond the life of the lock the engine took
    const renewedAt = ticks;
    await until(() => ticks >= renewedAt + 5); // the renewal ran at the new time
    await new Promise((r) => setTimeout(r, 50));
    assert.throws(() => other.acquireTaskLock("slots:krun"), (e: unknown) => e instanceof StoreError && e.code === "LOCK_HELD", "the lock expired: nobody renewed it");
  } finally {
    other.close();
    f.handlers["SIGTERM"]!();
    await done;
  }
});

test("through the real entry: a project lock that is lost stops the engine (exit 1), it does not go on", async () => {
  const f = fixture();
  let ticks = 0;
  const done = f.run({ tickMs: 10, lockRenewMs: 10, buildParts: async () => ({
    ...finalizing, recover: async () => undefined,
    tick: async () => {
      ticks++;
      if (ticks !== 2) return;
      const other = Store.open(join(f.home, "kiln.sqlite"), { clock: () => new Date() });
      other.transaction((db) => { db.exec("UPDATE locks SET token = token + 1 WHERE task_id = 'slots:krun'"); });
      other.close();
    },
  }) });
  const outcome = await Promise.race([done, new Promise<string>((r) => setTimeout(() => r("still running"), 3000))]);
  if (outcome === "still running") f.handlers["SIGTERM"]!();
  assert.equal(outcome, 1, "the engine went on after it lost the project");
});

test("through the real entry: the start removes leftover slots by asking docker for the project's slots", async () => {
  const f = fixture();
  const log = join(f.dir, "docker.log");
  const bin = join(f.dir, "docker");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit 0\n`);
  chmodSync(bin, 0o755);
  let ticks = 0;
  const done = f.run({ dockerBin: bin, buildParts: async () => ({ ...finalizing, tick: async () => { ticks++; }, recover: async () => undefined }) });
  await until(() => ticks >= 1);
  f.handlers["SIGTERM"]!();
  assert.equal(await done, 0, f.err.join(""));
  assert.match(readFileSync(log, "utf8"), /ps -a --filter label=kiln\.slot/, "docker was asked for the slots at start");
});

test("through the real entry: the second signal leaves at once with 130, and the first one only stops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-sig-"));
  const f = fixture();
  const codes: number[] = [];
  const host: SignalHost = { on: (s, fn) => { f.handlers[s] = fn; }, off: () => undefined, exit: (c) => { codes.push(c); throw new Error("exit"); } };
  let ticks = 0;
  const done = runCli(["start", "--project", join(f.dir, "project"), "--home", f.home], { stdout: () => undefined, stderr: () => undefined }, { env: ENV, cwd: dir, clock: () => new Date(), start: { host, tickMs: 5, buildParts: async () => ({ ...finalizing, tick: async () => { ticks++; }, recover: async () => undefined }) } });
  await until(() => ticks >= 1);
  f.handlers["SIGTERM"]!();
  assert.deepEqual(codes, [], "the first signal only stops");
  assert.throws(() => f.handlers["SIGTERM"]!(), /exit/);
  assert.deepEqual(codes, [130]);
  assert.equal(await done, 0);
});
