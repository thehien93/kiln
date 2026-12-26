import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CHECKED_EVENT, EXPECTED_EVENT } from "../checkpoint/index.ts";
import { RunAborted } from "./abort.ts";
import { TASK_ID, rig } from "./dossier-kit.ts";
import type { Rig } from "./dossier-kit.ts";
import { runTask } from "./loop.ts";
import { handoffOf, resultOf } from "./test-kit.ts";

const open: Rig[] = [];
const start = async (o: Parameters<typeof rig>[0] = {}): Promise<Rig> => { const r = await rig(o); open.push(r); return r; };
afterEach(async () => { for (const r of open.splice(0)) await r.cleanup(); });
const events = (r: Rig, type: string) => r.rt.deps.store.listEvents(TASK_ID).filter((e) => e.type === type);
const checks = (r: Rig) => events(r, CHECKED_EVENT).map((e) => e.payload as { intact: boolean; added?: string[]; between?: boolean });

describe("the window between two runs", () => {
  test("a foreign write between two runs is seen before the second spawn; the engine's own writes between them are not", async () => {
    const r = await start();
    r.hooks.prepare = (n) => { if (n === 2) writeFileSync(join(r.dossierRoot, "between.txt"), "x"); };
    const end = await runTask(r.rt.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /between two runs, before run r-0002: added: between\.txt/);
    assert.equal(r.calls.length, 1, "the second agent was never started");
    const last = checks(r).at(-1)!;
    assert.deepEqual([last.intact, last.between, last.added], [false, true, ["between.txt"]]);
    assert.equal(checks(r)[0]!.intact, true, "the first run, with the engine's brief, progress and handoff around it, was intact");
  });

  test("the window is named: a foreign write to a path that the engine wrote in between too is NOT seen (docs/dossier-check.md)", async () => {
    const r = await start();
    r.hooks.prepare = (n) => { if (n === 2) writeFileSync(join(r.dossierRoot, "progress.json"), "{}\n"); };
    const end = await runTask(r.rt.deps);
    assert.notEqual(end.reason, "policy", "documented limit: progress.json is also written by the engine");
  });
});

describe("a kill around the comparison", () => {
  test("after the comparison event: the recovery finds a comparison made and does not look again or block", async () => {
    const r = await start();
    const ctl = new AbortController();
    r.rt.deps.signal = ctl.signal;
    r.hooks.checkpoint = async () => { ctl.abort(new Error("shutdown")); throw new RunAborted("shutdown"); };
    await assert.rejects(runTask(r.rt.deps), (e: unknown) => e instanceof RunAborted);
    assert.equal(events(r, EXPECTED_EVENT).length, 1);
    assert.deepEqual(checks(r).map((c) => c.intact), [true], "the comparison was made before the kill");
    const again = await r.reopen();
    open.push(again);
    const end = await runTask(again.rt.deps);
    assert.notEqual(end.reason, "policy", end.detail);
    assert.equal(checks(again).filter((c) => !c.intact).length, 0, "the recovery found nothing to blame: the engine had written after the comparison");
    assert.equal(again.calls.length > 0, true, "the task went on");
  });

  test("a dossier from before this change, with an open run and no expected state: the recovery does not block it", async () => {
    const r = await start();
    const ctl = new AbortController();
    r.rt.deps.signal = ctl.signal;
    r.agent.run = (input) => { ctl.abort(new Error("shutdown")); return resultOf({ exitReason: "aborted", handoff: handoffOf(input) }); };
    await assert.rejects(runTask(r.rt.deps), (e: unknown) => e instanceof RunAborted);
    r.close();
    const db = new DatabaseSync(join(r.home, "kiln.sqlite"));
    // The events table refuses deletes; this test builds the state of an older engine by taking the guard's two event types out.
    for (const t of db.prepare("select name from sqlite_master where type = 'trigger' and tbl_name = 'events'").all()) db.exec(`drop trigger ${String((t as { name: string }).name)}`);
    db.prepare("delete from events where type in (?, ?)").run(EXPECTED_EVENT, CHECKED_EVENT);
    db.close();
    const old = await r.reopen();
    open.push(old);
    assert.equal(events(old, EXPECTED_EVENT).length, 0);
    const end = await runTask(old.rt.deps);
    assert.notEqual(end.reason, "policy", end.detail);
    assert.equal(old.calls.length > 0, true, "the task went on");
  });
});

describe("two tasks at once", () => {
  test("a write into the dossier of another task blocks that task only; the writer's own check stays intact", async () => {
    const a = await start();
    const b = await start();
    let release = (): void => undefined;
    const bStarted = new Promise<void>((res) => { release = res; });
    let aIsRunning = (): void => undefined;
    const aStarted = new Promise<void>((res) => { aIsRunning = res; });
    a.agent.run = async (input) => { aIsRunning(); await bStarted; return resultOf({ handoff: handoffOf(input) }); };
    b.agent.run = async (input) => { await aStarted; writeFileSync(join(a.dossierRoot, "from-b.txt"), "x"); release(); return resultOf({ handoff: handoffOf(input) }); }; // after the snapshot of A, however slow the machine
    const [ea, eb] = await Promise.all([runTask(a.rt.deps), runTask(b.rt.deps)]);
    assert.deepEqual([ea.status, ea.reason], ["blocked", "policy"], ea.detail);
    assert.match(ea.detail, /added: from-b\.txt/);
    assert.notEqual(eb.reason, "policy", eb.detail);
    assert.equal(checks(b).every((c) => c.intact), true, "the snapshot of B covers only B");
  });
});
