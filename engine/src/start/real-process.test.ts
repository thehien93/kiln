import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { createProjectRepos } from "../git/index.ts";
import { Store, releaseLease } from "../store/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import { readNet, seedNet, ticket } from "./fake-net.ts";
import { until } from "./testkit.ts";

// The child is the production entry (`kiln start`) with fakes at the outer edge only: GitHub and the model behind `fetch`, docker, the agent.
const CHILD = fileURLToPath(new URL("./start-child.ts", import.meta.url));
const alive: ChildProcess[] = [];
afterEach(() => { for (const c of alive.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL"); });

const PROJECT = `kiln: 1
id: site
repo: { path: /x, remote: github.com/acme/site, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-6 } }
tracker: { kind: github-issues, query: { labels: [kiln:ready] }, states: { claimed: kiln:running, review: kiln:review, blocked: kiln:blocked } }
`;

type Scenario = { lockRenewMs?: number; killOnce?: string; rejectOnce?: string[]; hold?: boolean; fence?: boolean };
type Rig = { home: string; net: string; project: string; scenario: Scenario & { keyFile: string }; cleanup: () => Promise<void> };
type Child = { proc: ChildProcess; out: string[]; err: string[]; exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> };

async function rig(issues: number[], sc: Scenario = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "kiln-real-"));
  const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT });
  const project = join(dir, "project");
  execFileSync("git", ["clone", "-q", fixture.project.engineGit, project]);
  const keyFile = join(dir, "app.pem");
  writeFileSync(keyFile, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  const net = join(dir, "net");
  execFileSync("mkdir", ["-p", net]);
  seedNet(net, issues.map((n) => ticket(n, `Task number ${n}`)));
  return { home: join(dir, "home"), net, project, scenario: { ...sc, keyFile }, cleanup: fixture.cleanup };
}

function start(r: Rig): Child {
  const file = join(r.net, "scenario.json");
  writeFileSync(file, JSON.stringify(r.scenario));
  const proc = spawn(process.execPath, [CHILD, r.home, r.project, r.net, file], { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
  alive.push(proc);
  const out: string[] = [];
  const err: string[] = [];
  proc.stdout!.on("data", (d: Buffer) => out.push(d.toString()));
  proc.stderr!.on("data", (d: Buffer) => err.push(d.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => proc.on("exit", (code, signal) => res({ code, signal })));
  return { proc, out, err, exit };
}
const lines = (r: Rig, name: string): string[] => (existsSync(join(r.net, name)) ? readFileSync(join(r.net, name), "utf8").split("\n").filter(Boolean) : []);
const reader = (r: Rig): Store => Store.open(join(r.home, "kiln.sqlite"), { clock: () => new Date(), busyTimeoutMs: 5000 });
function status(r: Rig, id: string): string | undefined {
  if (!existsSync(join(r.home, "kiln.sqlite"))) return undefined;
  const s = reader(r);
  try { return s.getTask(id)?.status; } finally { s.close(); }
}

const T = 20_000;
const taskIds = (n: number): string[] => Array.from({ length: n }, (_, k) => `site#${k + 1}`);
const open = (r: Rig, id: string): string[] => {
  const s = reader(r);
  try { return s.listEvents(id).map((e) => e.type); } finally { s.close(); }
};
async function stopAndExpect(c: Child, signal: "SIGTERM" | "SIGINT" = "SIGTERM"): Promise<void> {
  c.proc.kill(signal);
  const end = await Promise.race([c.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no exit within 8 s of ${signal}; err: ${c.err.join("").slice(-500)}`)), 8000))]);
  assert.deepEqual(end, { code: 0, signal: null }, c.err.join("").slice(-800));
  assert.ok(c.out.join("").includes("stopped project site"), c.out.join(""));
}
const wait = (what: string, cond: () => boolean, c: Child, ms = T): Promise<void> =>
  until(cond, what, ms).catch((e: unknown) => { throw new Error(`${String(e)}; err: ${c.err.join("").slice(-700)}`); });

test("three tickets from GitHub reach PR_OPEN through the real intake, one is rejected once; SIGTERM ends with 0 and no second agent", async () => {
  const r = await rig([1, 2, 3], { rejectOnce: ["site#2"] });
  const c = start(r);
  try {
    await wait("three tasks at PR_OPEN", () => taskIds(3).every((id) => status(r, id) === "PR_OPEN"), c, 40_000);
    assert.deepEqual(lines(r, "agent.log").map((l) => l.replace(/ run \d+/, "")).sort(), ["spawn site#1", "spawn site#2", "spawn site#2", "spawn site#3"], "the rejected ticket had two runs, the others one");
    assert.ok(lines(r, "net.log").some((l) => /access_tokens$/.test(l)), "a token was minted through the real App flow");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  test(`${sig} while agents run: they are told, no new dispatch, exit 0`, async () => {
    const r = await rig([1, 2, 3, 4], { hold: true });
    const c = start(r);
    try {
      await wait("three agents running", () => lines(r, "agent.log").length >= 3, c);
      await stopAndExpect(c, sig);
      assert.equal(lines(r, "agent.log").filter((l) => l.startsWith("spawn")).length, 3, "the fourth ticket was never dispatched: three workers, then the stop");
    } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
  });
}

for (const point of ["in-intake", "after-reserve", "after-accept"] as const) {
  test(`SIGKILL ${point}, then a new start through the real recovery: the ticket reaches PR_OPEN with one claim comment, no run left open`, async () => {
    const r = await rig([1], { killOnce: point });
    const first = start(r);
    const died = await Promise.race([first.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`the first process did not die; err: ${first.err.join("").slice(-500)}`)), 30_000))]);
    assert.equal(died.signal, "SIGKILL");
    writeFileSync(join(r.net, "skew"), String(10 * 60_000)); // ten minutes pass before the next start: the crash backoff and the dead lease are over
    const before = lines(r, "net.log").length;
    const second = start(r);
    try {
      await wait("the second process asks GitHub (it is up and has installed its handlers)", () => lines(r, "net.log").length > before, second);
      await wait("PR_OPEN after the restart", () => status(r, "site#1") === "PR_OPEN", second, 40_000);
      const spawns = lines(r, "agent.log").filter((l) => l.startsWith("spawn"));
      assert.equal(new Set(spawns).size, spawns.length, "no run id twice");
      assert.equal(spawns.length, point === "after-reserve" ? 1 : 1, "one agent in all: the run reserved before the kill never spawned");
      const claim = readNet(r.net).issues[0]!.comments.filter((c2) => c2.user === "kiln-app[bot]");
      assert.equal(claim.length, new Set(claim.map((c2) => c2.body.split("\n", 1)[0])).size, "no claim comment twice");
      const s = reader(r);
      try {
        assert.equal(s.listOpenRuns().length, 0, "no run is left open");
        if (point === "after-reserve") assert.ok(s.listEvents("site#1").some((e) => e.type === "run.recovered"), "the start wrote `run.recovered`, which the loop of the task reads to count the crash once");
      } finally { s.close(); }
      await stopAndExpect(second);
    } finally { second.proc.kill("SIGKILL"); await r.cleanup(); }
  });
}

test("a process that lost its lease writes nothing after that, and the next holder is not refused", async () => {
  const r = await rig([1], { fence: true });
  const c = start(r);
  try {
    await wait("the agent is mid-run", () => lines(r, "fence.log").includes("waiting"), c);
    const owner = Store.open(join(r.home, "kiln.sqlite"), { clock: () => new Date() });
    try {
      const held = owner.getTask("site#1");
      assert.ok(held && held.leaseOwner !== null);
      assert.equal(releaseLease(owner, "site#1", held.fence), true);
    } finally { owner.close(); }
    writeFileSync(join(r.net, "go"), "");
    await wait("both holders tried", () => lines(r, "fence.log").filter((l) => l.startsWith("result")).length >= 2, c);
    const results = lines(r, "fence.log").filter((l) => l.startsWith("result"));
    assert.ok(!results.some((l) => /fence 1 written/.test(l)), results.join("\n"));
    assert.ok(results.some((l) => /LEASE_LOST/.test(l)), results.join("\n"));
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("the start sweeps the grader refs a killed engine left, and keeps none for a task that is not running", async () => {
  const r = await rig([1], { hold: true });
  const repos = await createProjectRepos(join(r.home, "projects", "site", "repos"));
  const tree = execFileSync("git", ["--git-dir", repos.engineGit, "mktree"], { input: "", encoding: "utf8" }).trim();
  const commit = execFileSync("git", ["--git-dir", repos.engineGit, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "ghost"], { encoding: "utf8" }).trim();
  execFileSync("git", ["--git-dir", repos.engineGit, "update-ref", "refs/heads/kiln-grade/ghost-9/abc123", commit]);
  const refs = (): string => execFileSync("git", ["--git-dir", repos.engineGit, "for-each-ref", "refs/heads/kiln-grade/"], { encoding: "utf8" });
  assert.match(refs(), /ghost-9/);
  const c = start(r);
  try {
    await wait("the engine is dispatching", () => lines(r, "agent.log").length >= 1, c);
    assert.equal(refs(), "", "the stale grader ref was swept at the start");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("the project lock is taken over while an agent runs: the agent is told to stop through the signal, the engine exits 1 and leaves the slots alone", async () => {
  const r = await rig([1], { hold: true, lockRenewMs: 100 });
  const c = start(r);
  try {
    await wait("the agent is running", () => lines(r, "agent.log").length >= 1, c);
    const s = Store.open(join(r.home, "kiln.sqlite"), { clock: () => new Date() });
    try { s.transaction((db) => { db.exec("UPDATE locks SET token = token + 1 WHERE task_id = 'slots:site'"); }); } finally { s.close(); }
    const end = await Promise.race([c.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`the engine did not stop; err: ${c.err.join("").slice(-500)}`)), 15_000))]);
    assert.deepEqual(end, { code: 1, signal: null }, c.err.join("").slice(-500));
    assert.ok(lines(r, "agent.log").includes("stopped site#1"), `the agent was not told to stop: ${lines(r, "agent.log").join(" | ")}`);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});
