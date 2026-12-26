import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { blockedMarker } from "../reconciler/blocked-duty.ts";
import { BRANCH, REF, dropWorld, headWorld, person, tip } from "../resume/testkit.ts";
import type { World } from "../resume/testkit.ts";
import type { Step } from "../resume/head.ts";
import { step } from "../scheduler/testkit.ts";
import { lastBlockSeq } from "../state/index.ts";
import { Store } from "../store/index.ts";
import { readNet, save, seedNet, ticket } from "./fake-net.ts";
import { rig } from "./process-kit.ts";
import type { Rig } from "./process-kit.ts";

// `kiln resume` of a task blocked by a person's push, as a real process killed (SIGKILL) at each step: nothing is half done, and running it again finishes it.
const CHILD = fileURLToPath(new URL("./resume-child.ts", import.meta.url));
const POINTS: Step[] = ["look", "fetched", "guarded", "relook", "ref-moved", "dossier", "committed"];
const rigs: Rig[] = [];
const worlds: World[] = [];
let shared: Rig | undefined;
after(async () => { for (const w of worlds) await dropWorld(w); for (const r of rigs) await r.cleanup(); });

type Case = { home: string; net: string; w: World; theirs: string; seq: number; r: Rig };
let n = 0;
/** A home with a task blocked by a head that a person pushed, the remote with that head, the ticket with the engine's comment and an answer after it. */
async function scene(): Promise<Case> {
  shared ??= await rig([1]);
  if (!rigs.includes(shared)) rigs.push(shared);
  const r = shared;
  const base = mkdtempSync(join(tmpdir(), `kiln-resume-kill-${n++}-`));
  const home = join(base, "home");
  const net = join(base, "net");
  mkdirSync(home, { recursive: true });
  mkdirSync(net, { recursive: true });
  const w = await headWorld(join(home, "projects", "site", "repos"));
  worlds.push(w);
  const store = Store.open(join(home, "kiln.sqlite"), { clock: () => new Date() });
  try {
    store.createTask({ id: "site#1", project: "site", maxRuns: 10 });
    for (const [name, ctx] of [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"], ["head-diverged"]] as [string, object?][]) step(store, "site#1", name, ctx ?? {});
    const seq = lastBlockSeq(store.listEvents("site#1"))!;
    const theirs = await person(w, { "fix.txt": "fixed by a person\n" });
    const issue = ticket(1, "Task number 1");
    issue.comments.push({ id: 5, user: "kiln-app[bot]", body: `Blocked: head-diverged.\n${blockedMarker("site#1", seq)}`, at: "2026-12-06T10:00:00Z" }, { id: 6, user: "maint", body: "Keep the branch as it is; I fixed the test.", at: "2026-12-06T10:01:00Z" });
    seedNet(net, [issue]);
    return { home, net, w, theirs, seq, r };
  } finally { store.close(); }
}

type Out = { code: number | null; signal: NodeJS.Signals | null; out: string; err: string };
function run(c: Case, extra: { killAt?: Step; moveAt?: Step; args?: string[] } = {}): Promise<Out> {
  const plan = { home: c.home, project: c.r.project, net: c.net, remote: c.w.remote, keyFile: c.r.scenario.keyFile, id: "site#1", engineHead: c.w.engineHead, ...extra };
  const proc = spawn(process.execPath, [CHILD, JSON.stringify(plan)], { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
  proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
  return new Promise((res) => proc.on("exit", (code, signal) => res({ code, signal, out, err })));
}

function look(c: Case) {
  const s = Store.open(join(c.home, "kiln.sqlite"), { clock: () => new Date() });
  try {
    const ev = s.listEvents("site#1");
    const of = (type: string) => ev.filter((e) => e.type === type);
    return {
      task: s.getTask("site#1")!, resumes: of("task.transition").filter((e) => (e.payload as { event: string }).event === "resume").length,
      adopted: of("task.head_adopted").map((e) => (e.payload as { sha: string }).sha), refills: of("task.budget_refill").length, answers: of("task.answers"),
      expected: s.getPushState("site", REF).lastPushedSha,
    };
  } finally { s.close(); }
}

for (const point of POINTS) {
  test(`criterion 7: SIGKILL at the step "${point}" of a head resume: nothing is half done, and the same command run again finishes it once`, async () => {
    const c = await scene();
    const killed = await run(c, { killAt: point });
    assert.equal(killed.signal, "SIGKILL", `${killed.err}`);
    const mid = look(c);
    const committed = point === "committed";
    assert.equal(mid.task.status, committed ? "QUEUED" : "BLOCKED", `state after the kill at ${point}`);
    assert.deepEqual([mid.resumes, mid.adopted.length, mid.refills, mid.answers.length], committed ? [1, 1, 0, 1] : [0, 0, 0, 0], "all of the transaction or none of it (the row of the head refills nothing: spec 4.2 line 320)");
    const engineRef = await tip(c.w.git.engineGit, REF);
    assert.equal(engineRef, ["ref-moved", "dossier", "committed"].includes(point) ? c.theirs : c.w.engineHead, "the branch of engine.git moves only at ref-moved");
    assert.equal(await tip(c.w.git.engineGit, `refs/kiln-foreign/${BRANCH}`) === null || !["ref-moved", "dossier", "committed"].includes(point), true, "no temporary ref once the head was taken");

    const again = await run(c);
    if (committed) {
      assert.equal(again.code, 1, "the act was done: a second call is refused");
      assert.match(again.err, /QUEUED, not BLOCKED/);
    } else {
      assert.equal(again.code, 0, `${again.out}${again.err}`);
      assert.match(again.out, /resumed site#1: the task is QUEUED, with the head of the branch as it is now/);
      assert.match(again.out, /1 comment\(s\) after the block reach the next run/);
    }
    const end = look(c);
    assert.deepEqual([end.task.status, end.task.resumeStage, end.resumes, end.adopted, end.refills, end.answers.length, end.expected, end.task.maxRuns], ["QUEUED", "verify", 1, [c.theirs], 0, 1, c.theirs, 10], "one effect each, however many calls");
    assert.equal(await tip(c.w.git.engineGit, REF), c.theirs);
    assert.deepEqual((end.answers[0]!.payload as { items: { login: string }[] }).items.map((a) => a.login), ["maint"]);
  });
}

test("criterion 3: a head that moved between the look and the act is refused and shown, nothing changes, and the command run again takes the newer head", async () => {
  const c = await scene();
  const refused = await run(c, { moveAt: "guarded" });
  assert.equal(refused.code, 1, `${refused.out}${refused.err}`);
  assert.match(refused.err, /the branch moved again: you were shown [0-9a-f]{12}, it is at [0-9a-f]{12} now/);
  const mid = look(c);
  assert.deepEqual([mid.task.status, mid.resumes, mid.adopted.length, mid.expected], ["BLOCKED", 0, 0, null]);
  assert.equal(await tip(c.w.git.engineGit, REF), c.w.engineHead);
  const second = await tip(c.w.remote, REF);
  assert.notEqual(second, c.theirs);
  const ok = await run(c);
  assert.equal(ok.code, 0, `${ok.out}${ok.err}`);
  assert.deepEqual(look(c).adopted, [second], "the newer head is the one taken in");
});

test("criterion 3: --head names what the person saw: another head is refused before anything is fetched", async () => {
  const c = await scene();
  const out = await run(c, { args: ["--head", c.w.engineHead] });
  assert.equal(out.code, 1, `${out.out}${out.err}`);
  assert.match(out.err, new RegExp(`you named ${c.w.engineHead.slice(0, 12)}, the branch is at ${c.theirs.slice(0, 12)} now`));
  assert.equal(look(c).task.status, "BLOCKED");
  const ok = await run(c, { args: ["--head", c.theirs] });
  assert.equal(ok.code, 0, `${ok.out}${ok.err}`);
});

test("criterion 3: a head that touches CI paths is refused with the reason and the task stays blocked", async () => {
  const c = await scene();
  await person(c.w, { ".github": { workflows: { "ci.yml": "on: push\n" } } }, c.theirs);
  const out = await run(c);
  assert.equal(out.code, 1, `${out.out}${out.err}`);
  assert.match(out.err, /is not taken/);
  const mid = look(c);
  assert.deepEqual([mid.task.status, mid.adopted.length], ["BLOCKED", 0]);
  assert.equal(await tip(c.w.git.engineGit, REF), c.w.engineHead);
  assert.ok(readNet(c.net).issues.length === 1 && save !== undefined);
});
