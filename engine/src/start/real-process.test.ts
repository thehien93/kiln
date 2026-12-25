import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createProjectRepos } from "../git/index.ts";
import { Store, releaseLease } from "../store/index.ts";
import { runCli } from "../cli/commands.ts";
import { openRuntime } from "../run/runtime.ts";
import { readNet } from "./fake-net.ts";
import { taskFileOf } from "./task-runner.ts";
import { PROJECT, T, lines, open, reader, rig, start, status, stopAndExpect, taskIds, wait } from "./process-kit.ts";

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

for (const [name, text, want] of [["a project with a database service", PROJECT.replace("workspace: { ports: { app: 3000 } }", "workspace: { ports: { app: 3000 }, services: [postgres] }"), "true"], ["a project without one", PROJECT, "false"]] as const) {
  test(`${name}: every slot of the engine's pool is made with database=${want}`, async () => {
    const r = await rig([1], { hold: true }, text);
    const c = start(r);
    try {
      await wait("the slot was made", () => lines(r, "slots.log").length >= 1, c);
      assert.deepEqual(lines(r, "slots.log").map((l) => l.replace(/ s\d+ /, " s? ")), [`create s? database=${want}`]);
      await stopAndExpect(c);
    } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
  });
}

test("`kiln run` against a `kiln start` in ANOTHER process is refused, names the holder and touches no slot of it", async () => {
  const r = await rig([1], { hold: true });
  const c = start(r);
  try {
    await wait("an agent runs", () => lines(r, "agent.log").length >= 1, c);
    const slotsBefore = lines(r, "slots.log");
    const touched: string[] = [];
    const out: string[] = [];
    const code = await runCli(["run", taskFileOf(r.home, "site", "site#1"), "--repo", r.project, "--home", r.home], { stdout: (x) => void out.push(x), stderr: (x) => void out.push(x) }, {
      env: { ANTHROPIC_API_KEY: "k-0123456789" }, cwd: r.project, clock: () => new Date(),
      open: async (o) => await openRuntime({
        ...o,
        slotRunner: { create: async () => { touched.push("create"); throw new Error("no slot may be made"); }, destroy: async () => { touched.push("destroy"); } },
        recoverSlots: { list: async () => { touched.push("list"); return []; }, destroy: async () => { touched.push("recover-destroy"); } } as never,
      }),
    });
    assert.notEqual(code, 0, out.join(""));
    assert.match(out.join(""), /project site is already run by another engine or `kiln run` \(pid \d+/);
    assert.deepEqual(touched, [], "not one slot function of kiln run was called");
    assert.deepEqual(lines(r, "slots.log"), slotsBefore, "the engine's pool was not touched either");
    assert.equal(lines(r, "agent.log").length, 1, "the task of the engine still runs once");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});
