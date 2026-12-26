import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { runCli } from "../cli/commands.ts";
import { ACCEPTED_EVENT, CHECKED_EVENT, EXPECTED_EVENT } from "../checkpoint/index.ts";
import { RunAborted } from "./abort.ts";
import { TASK_ID, rig } from "./dossier-kit.ts";
import type { Rig } from "./dossier-kit.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { handoffOf, resultOf } from "./test-kit.ts";

const open: Rig[] = [];
const start = async (o: Parameters<typeof rig>[0] = {}): Promise<Rig> => { const r = await rig(o); open.push(r); return r; };
afterEach(async () => { for (const r of open.splice(0)) await r.cleanup(); });
const events = (r: Rig, type: string) => r.rt.deps.store.listEvents(TASK_ID).filter((e) => e.type === type);
const status = (r: Rig): string => r.rt.deps.store.getTask(TASK_ID)!.status;

/** `kiln resume <task.yaml>` as a person types it: its own process opens the runtime, so the one of the rig must be closed first. */
async function resume(r: Rig): Promise<{ code: number; out: string }> {
  r.close();
  const out: string[] = [];
  const code = await runCli(["resume", r.taskFile, "--repo", r.repo, "--home", r.home], { stdout: (t) => out.push(t), stderr: (t) => out.push(t) }, { env: { ANTHROPIC_API_KEY: "k-0123456789" }, cwd: "/", clock: () => new Date() });
  return { code, out: out.join("") };
}

/** The scheduler stops the task while the agent runs, after the agent changed the dossier (or not). */
async function deadRun(tamper: ((root: string) => void) | undefined): Promise<Rig> {
  const r = await start();
  const ctl = new AbortController();
  r.rt.deps.signal = ctl.signal;
  r.agent.run = (input) => { tamper?.(r.dossierRoot); ctl.abort(new Error("shutdown")); return resultOf({ exitReason: "aborted", handoff: handoffOf(input) }); };
  await assert.rejects(runTask(r.rt.deps), (e: unknown) => e instanceof RunAborted);
  const again = await r.reopen();
  open.push(again);
  return again;
}

describe("a person ends a block of the dossier with `kiln resume <task.yaml>`", () => {
  test("kill, foreign write, start (blocked, paths and command named), start again (blocked once, no new events), resume, the task goes on", async () => {
    const r1 = await deadRun((root) => writeFileSync(join(root, "notes.txt"), "evil\n"));
    const end = await runTask(r1.rt.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /added: notes\.txt/);
    assert.match(end.detail, /kiln resume <task\.yaml>/);
    assert.equal(r1.calls.length, 0);
    assert.equal(status(r1), "BLOCKED");
    const r2 = await r1.reopen();
    open.push(r2);
    const before = r2.rt.deps.store.listEvents(TASK_ID).length;
    const again = await runTask(r2.rt.deps);
    assert.deepEqual([again.status, again.reason], ["blocked", "policy"]);
    assert.equal(r2.rt.deps.store.listEvents(TASK_ID).length, before, "the second start piled nothing up");
    assert.equal(events(r2, CHECKED_EVENT).filter((e) => (e.payload as { intact: boolean }).intact === false).length, 1);

    const { code, out } = await resume(r2);
    assert.equal(code, 0, out);
    assert.match(out, /added: notes\.txt/);
    assert.match(out, /accepted the dossier/);
    const r3 = await r2.reopen();
    open.push(r3);
    assert.equal(events(r3, ACCEPTED_EVENT).length, 1);
    assert.notEqual(status(r3), "BLOCKED");
    await runTask(r3.rt.deps);
    assert.equal(r3.calls.length > 0, true, "the task went on");
    assert.equal(events(r3, CHECKED_EVENT).filter((e) => (e.payload as { intact: boolean }).intact === false).length, 1, "no new difference: the accepted state is the basis");
  });

  test("a change after the resume is a new difference: before the next run, and during it", async () => {
    const r1 = await deadRun((root) => writeFileSync(join(root, "notes.txt"), "evil\n"));
    await runTask(r1.rt.deps);
    assert.equal((await resume(r1)).code, 0);
    writeFileSync(join(r1.dossierRoot, "later.txt"), "after the resume\n");
    const r2 = await r1.reopen();
    open.push(r2);
    const end = await runTask(r2.rt.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /added: later\.txt/);
    assert.equal(r2.calls.length, 0, "no agent was started");

    const r3 = await deadRun((root) => writeFileSync(join(root, "notes.txt"), "evil\n"));
    await runTask(r3.rt.deps);
    assert.equal((await resume(r3)).code, 0);
    const r4 = await r3.reopen();
    open.push(r4);
    r4.agent.run = (input) => { writeFileSync(join(r4.dossierRoot, "during.txt"), "x"); return resultOf({ handoff: handoffOf(input) }); };
    const second = await runTask(r4.rt.deps);
    assert.deepEqual([second.status, second.reason], ["blocked", "policy"], second.detail);
    assert.match(second.detail, /added: during\.txt/);
    assert.equal(r4.calls.length, 1);
  });

  test("if the foreign write was undone, resume says so", async () => {
    const r1 = await deadRun((root) => writeFileSync(join(root, "notes.txt"), "evil\n"));
    await runTask(r1.rt.deps);
    unlinkSync(join(r1.dossierRoot, "notes.txt"));
    const { code, out } = await resume(r1);
    assert.equal(code, 0, out);
    assert.match(out, /equals the last expected state again/);
  });

  test("with nothing to accept it changes nothing; while an engine works on the task it cannot open", async () => {
    const r = await start();
    const out: string[] = [];
    const live = await runCli(["resume", r.taskFile, "--repo", r.repo, "--home", r.home], { stdout: (t) => out.push(t), stderr: (t) => out.push(t) }, { env: { ANTHROPIC_API_KEY: "k-0123456789" }, cwd: "/", clock: () => new Date() });
    assert.notEqual(live, 0, "the engine of the rig holds the task lock");
    assert.equal(events(r, ACCEPTED_EVENT).length, 0);
    const none = await resume(r);
    assert.equal(none.code, 0, none.out);
    assert.match(none.out, /nothing to accept/);
  });

  test("over the bound resume refuses and names the way out; removing old evidence makes it work (and the task goes on)", async () => {
    const r1 = await start();
    const bulk = join(r1.dossierRoot, "evidence", "r-0000");
    mkdirSync(bulk, { recursive: true });
    for (let i = 0; i < 5100; i++) writeFileSync(join(bulk, `f${i}`), "");
    assert.equal(readdirSync(bulk).length, 5100, "the input is over the bound of 5000 paths");
    const end = await runTask(r1.rt.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /too_large[\s\S]*Remove old evidence[\s\S]*kiln resume/);
    assert.equal(r1.calls.length, 0);

    const refused = await resume(r1);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /Remove old evidence/);
    assert.match(refused.out, /evidence\/r-0000 \(5100 paths/, "the heaviest folder is named");

    for (const f of readdirSync(bulk)) unlinkSync(join(bulk, f));
    rmdirSync(bulk);
    const accepted = await resume(r1);
    assert.equal(accepted.code, 0, accepted.out);
    assert.match(accepted.out, /accepted the dossier/);
    const r2 = await r1.reopen();
    open.push(r2);
    await runTask(r2.rt.deps);
    assert.equal(r2.calls.length > 0, true, "the task went on");
  });
});
