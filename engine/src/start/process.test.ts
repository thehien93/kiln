import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { Store, releaseLease } from "../store/index.ts";
import { until } from "./testkit.ts";

// A real `kiln start` process (fake-child.ts) with a fake tracker, GitHub and agent behind its interfaces: no network, no key.
const CHILD = fileURLToPath(new URL("./fake-child.ts", import.meta.url));
const alive: ChildProcess[] = [];
afterEach(() => { for (const c of alive.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL"); });

type Scenario = { project: string; tickets: { id: string; dependsOn: string[] }[]; rejectOnce: string[]; killOnce?: string; hold?: boolean; fence?: boolean };
type Child = { proc: ChildProcess; out: string[]; err: string[]; exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> };

function start(home: string, sc: Scenario): Child {
  const file = join(home, "scenario.json");
  writeFileSync(file, JSON.stringify(sc));
  const proc = spawn(process.execPath, [CHILD, home, file], { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
  alive.push(proc);
  const out: string[] = [];
  const err: string[] = [];
  proc.stdout!.on("data", (d: Buffer) => out.push(...d.toString().split("\n").filter(Boolean)));
  proc.stderr!.on("data", (d: Buffer) => err.push(d.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => proc.on("exit", (code, signal) => r({ code, signal })));
  return { proc, out, err, exit };
}

const lines = (home: string, name: string): string[] => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").split("\n").filter(Boolean) : []);
const reader = (home: string): Store => Store.open(join(home, "kiln.sqlite"), { clock: () => new Date(), busyTimeoutMs: 5000 });
function status(home: string, id: string): string | undefined {
  const s = reader(home);
  try { return s.getTask(id)?.status; } finally { s.close(); }
}
const tickets = (...t: [string, string[]?][]) => t.map(([id, dependsOn]) => ({ id, dependsOn: dependsOn ?? [] }));
const tmp = (): string => mkdtempSync(join(tmpdir(), "kiln-proc-"));
const prOpened = (home: string): string[] => {
  const s = reader(home);
  try { return ["p#1", "p#2", "p#3"].filter((id) => s.listEvents(id).some((e) => e.type === "pr.opened")); } finally { s.close(); }
};

test("three tickets reach a draft PR: one waits for a merge, one is rejected once; SIGTERM ends with 0, no slot held", async () => {
  const home = tmp();
  const c = start(home, { project: "p", tickets: tickets(["p#1"], ["p#2"], ["p#3", ["p#1"]]), rejectOnce: ["p#2"] });
  await until(() => status(home, "p#1") === "PR_OPEN" && status(home, "p#2") === "PR_OPEN", "p#1 and p#2 at PR_OPEN", 15000);
  await until(() => lines(home, "github.log").length === 2, "two PRs", 5000);
  // p#3 depends on p#1: nothing merged, so it was not claimed and no agent ran for it.
  assert.equal(status(home, "p#3"), "QUEUED");
  assert.ok(!lines(home, "agent.log").some((l) => l.includes("p#3")));
  writeFileSync(join(home, "merge.json"), JSON.stringify(["p#1"]));
  await until(() => status(home, "p#3") === "PR_OPEN", "p#3 at PR_OPEN after the merge", 15000);
  await until(() => prOpened(home).length === 3, "three pr.opened", 5000);
  assert.deepEqual(lines(home, "github.log").sort(), ["create p#1", "create p#2", "create p#3"]);
  assert.deepEqual(lines(home, "agent.log").map((l) => l.replace(/ run \d+/, "")).sort(), ["spawn p#1", "spawn p#2", "spawn p#2", "spawn p#3"], "the rejected ticket had two runs, the others one");
  assert.ok(c.out.indexOf("stage first-tick") < c.out.indexOf("stage dispatch"));
  c.proc.kill("SIGTERM");
  const end = await Promise.race([c.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no exit within 8 s of SIGTERM")), 8000))]);
  assert.deepEqual(end, { code: 0, signal: null }, c.err.join(""));
  assert.ok(c.out.includes("stage stopped") && c.out.includes("holders []"));
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  test(`${sig} while an agent runs: the agent is told, no new dispatch, slots released, exit 0`, async () => {
    const home = tmp();
    const c = start(home, { project: "p", tickets: tickets(["p#1"], ["p#2"], ["p#3"], ["p#4"]), rejectOnce: [], hold: true });
    await until(() => lines(home, "agent.log").length >= 3, "three agents running", 15000);
    c.proc.kill(sig);
    const end = await Promise.race([c.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no exit within 8 s of ${sig}`)), 8000))]);
    assert.deepEqual(end, { code: 0, signal: null }, c.err.join(""));
    assert.equal(lines(home, "agent.log").length, 3, "the fourth ticket was never dispatched: three workers, then the stop");
    assert.ok(c.out.includes("holders []"), c.out.join(" "));
  });
}

for (const point of ["after-reserve", "after-accept", "after-pr-create"] as const) {
  test(`SIGKILL ${point}, then a new start: no second PR, no second agent for a run, no lost task`, async () => {
    const home = tmp();
    const sc: Scenario = { project: "p", tickets: tickets(["p#1"]), rejectOnce: [], killOnce: point };
    const first = start(home, sc);
    assert.equal((await Promise.race([first.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("the first process did not die")), 15000))])).signal, "SIGKILL");
    const second = start(home, sc);
    await until(() => prOpened(home).includes("p#1"), "p#1 has a PR after the restart", 20000);
    assert.equal(status(home, "p#1"), "PR_OPEN");
    assert.deepEqual(lines(home, "github.log"), ["create p#1"], "one PR, whatever the kill point");
    const spawns = lines(home, "agent.log");
    assert.equal(new Set(spawns).size, spawns.length, "no run id twice");
    assert.equal(spawns.length, 1, "one agent in all: the run that was reserved before the kill never spawned");
    const s = reader(home);
    try {
      assert.equal(s.getTask("p#1")!.infra, point === "after-reserve" ? 1 : 0, "the crash counts once");
      assert.equal(s.listOpenRuns().length, 0, "no run is left open");
    } finally { s.close(); }
    second.proc.kill("SIGTERM");
    assert.equal((await second.exit).code, 0, second.err.join(""));
  });
}

test("the loop runs under the fence of its lease: a process that lost it mid-run writes nothing after that", async () => {
  const home = tmp();
  const c = start(home, { project: "p", tickets: tickets(["p#1"]), rejectOnce: [], fence: true });
  await until(() => lines(home, "fence.log").includes("waiting"), "the agent is mid-run", 15000);
  // The lease is taken away (another engine reaped it): the old holder keeps its token, the database no longer accepts it.
  const owner = Store.open(join(home, "kiln.sqlite"), { clock: () => new Date() });
  try {
    const held = owner.getTask("p#1");
    assert.ok(held && held.leaseOwner !== null, "the task is leased to the engine");
    assert.equal(releaseLease(owner, "p#1", held.fence), true);
  } finally {
    owner.close();
  }
  writeFileSync(join(home, "go"), "");
  // The engine hands the freed task to a new holder (fence 2); the old holder (fence 1) must be refused.
  await until(() => lines(home, "fence.log").filter((l) => l.startsWith("result")).length >= 2, "both holders tried to write", 10000);
  const results = lines(home, "fence.log").filter((l) => l.startsWith("result"));
  assert.ok(results.includes("result fence 1 LEASE_LOST"), results.join("\n"));
  assert.ok(!results.includes("result fence 1 written"), results.join("\n"));
  const reader2 = reader(home);
  try {
    const late = reader2.listEvents("p#1").filter((e) => e.type === "late.write").map((e) => (e.payload as { fence: number }).fence);
    assert.ok(!late.includes(1), `the old holder wrote: ${late.join(",")}`);
    assert.ok(late.every((f) => f >= 2), "only a holder of a newer lease wrote");
  } finally {
    reader2.close();
  }
  c.proc.kill("SIGTERM");
  assert.equal((await c.exit).code, 0, c.err.join(""));
});
