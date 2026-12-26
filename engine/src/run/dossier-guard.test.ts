import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { readJournal, storeEvidence, storeHandoff } from "../dossier/index.ts";
import type { RunInput } from "../adapters/agent/index.ts";
import { RunAborted } from "./abort.ts";
import { CHECKED_EVENT, EXPECTED_EVENT } from "./dossier-guard.ts";
import { HEALED_EVENT } from "./dossier-recover.ts";
import { TASK_ID, filesUnder, rig } from "./dossier-kit.ts";
import type { Rig } from "./dossier-kit.ts";
import { StoreError } from "../store/index.ts";
import { fencedStore } from "./fenced-store.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { handoffOf, resultOf } from "./test-kit.ts";

const open: Rig[] = [];
const start = async (o: Parameters<typeof rig>[0] = {}): Promise<Rig> => { const r = await rig(o); open.push(r); return r; };
afterEach(async () => { for (const r of open.splice(0)) await r.cleanup(); });
const events = (r: Rig, type: string) => r.rt.deps.store.listEvents(TASK_ID).filter((e) => e.type === type);
const lastChecked = (r: Rig) => events(r, CHECKED_EVENT).at(-1)!.payload as { intact: boolean; changed?: string[]; added?: string[]; removed?: string[]; why?: string; recovered?: boolean };

/** What the agent must not be able to do, in each of the ways a file can differ. */
const tampering: Array<[string, (root: string) => void, "changed" | "added" | "removed", string]> = [
  ["a file of the dossier is changed", (root) => writeFileSync(join(root, "task.yaml"), "task_id: evil\n"), "changed", "task.yaml"],
  ["a file is added", (root) => writeFileSync(join(root, "notes.txt"), "hi\n"), "added", "notes.txt"],
  ["a file is removed", (root) => unlinkSync(join(root, "contract.md")), "removed", "contract.md"],
  ["a file is replaced by a link", (root) => { unlinkSync(join(root, "contract.md")); symlinkSync("/etc/hosts", join(root, "contract.md")); }, "changed", "contract.md"],
  ["a file is added in a new folder", (root) => { mkdirSync(join(root, "deep")); writeFileSync(join(root, "deep", "x"), "x"); }, "added", "deep"],
];

describe("an agent run that changes the dossier ends as a policy failure (openRuntime + runTask)", () => {
  for (const [name, tamper, kind, path] of tampering) {
    test(name, async () => {
      const r = await start();
      r.agent.run = (input) => { tamper(r.dossierRoot); return resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"] }) }); };
      const end = await runTask(r.rt.deps);
      assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
      assert.match(end.detail, new RegExp(path.replace(".", "\\.")), "the paths are named");
      assert.equal(r.calls.length, 1, "never retried");
      assert.equal(r.rt.deps.store.getTask(TASK_ID)!.infra, 0, "not counted as infrastructure");
      assert.deepEqual(lastChecked(r)[kind], path === "deep" ? ["deep", "deep/x"] : [path]);
      assert.equal(lastChecked(r).intact, false);
      assert.equal(r.rt.deps.store.listRuns(TASK_ID).at(-1)!.outcome, "error-policy");
      assert.deepEqual(filesUnder(r.dossierRoot).filter((f) => f.startsWith("handoffs/") && f.endsWith(".json")), [], "the engine wrote no handoff of that run");
    });
  }

  test("the paths in the event are bounded and cleaned", async () => {
    const r = await start();
    r.agent.run = (input) => {
      for (let i = 0; i < 40; i++) writeFileSync(join(r.dossierRoot, `f${i}-\u202e${"x".repeat(300)}`.slice(0, 150)), "x");
      return resultOf({ handoff: handoffOf(input) });
    };
    const end = await runTask(r.rt.deps);
    assert.equal(end.reason, "policy");
    const c = lastChecked(r);
    assert.equal(c.added!.length, 10, "ten paths are listed");
    assert.equal(c.added!.every((p) => !p.includes("\u202e") && p.length <= 120), true);
    assert.equal((c as { more?: number }).more, 30, "and the event says how many are not listed");
  });

  test("a dossier that cannot be read is a difference, never intact", async () => {
    const r = await start();
    const locked = join(r.dossierRoot, "contract.md");
    r.agent.run = (input) => { chmodSync(locked, 0o000); return resultOf({ handoff: handoffOf(input) }); };
    const end = await runTask(r.rt.deps);
    chmodSync(locked, 0o600);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /cannot be read/);
    assert.equal(lastChecked(r).intact, false);
    assert.equal(r.calls.length, 1);
  });

  test("a dossier with more paths than the bound is refused before the spawn (fail closed); at the bound it is checked", async () => {
    const fill = async (extra: number): Promise<{ r: Rig; readonly atSpawn: number }> => {
      const calib = await start();
      mkdirSync(join(calib.dossierRoot, "evidence", "bulk"), { recursive: true });
      let seen = 0;
      calib.agent.run = (input) => { if (seen === 0) seen = filesUnder(calib.dossierRoot).length; return resultOf({ handoff: handoffOf(input) }); };
      await runTask(calib.rt.deps);
      const r = await start();
      mkdirSync(join(r.dossierRoot, "evidence", "bulk"), { recursive: true });
      for (let i = 0; i < 5000 - seen + extra; i++) writeFileSync(join(r.dossierRoot, "evidence", "bulk", `f${i}`), "");
      let atSpawn = 0;
      r.agent.run = (input) => { atSpawn = filesUnder(r.dossierRoot).length; return resultOf({ handoff: handoffOf(input) }); };
      return { r, get atSpawn() { return atSpawn; } };
    };
    const at = await fill(0);
    await runTask(at.r.rt.deps);
    assert.equal(at.atSpawn, 5000, "the input is exactly at the bound");
    assert.equal(at.r.calls.length > 0, true, "at the bound the agent ran");
    assert.equal((events(at.r, CHECKED_EVENT)[0]!.payload as { intact: boolean }).intact, true, "and its first comparison was made");
    const over = await fill(1);
    const end = await runTask(over.r.rt.deps);
    assert.equal(over.r.calls.length, 0, "no agent was started on a dossier that cannot be checked");
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /cannot be read before the run \(too_large\)/);
  });

  test("a file above the hash bound is compared by size, time and inode: what that means is exactly this", async () => {
    const r = await start();
    const big = join(r.dossierRoot, "evidence", "trace.bin");
    mkdirSync(join(r.dossierRoot, "evidence"), { recursive: true });
    writeFileSync(big, Buffer.alloc(5 * 1024 * 1024, 1));
    utimesSync(big, 1_000_000, 1_000_000); // whole seconds: the time can be put back exactly on every file system
    const t0 = statSync(big);
    r.agent.run = (input) => {
      const same = Buffer.alloc(5 * 1024 * 1024, 1);
      same[7] = 2; // same size, other bytes
      writeFileSync(big, same);
      utimesSync(big, 1_000_000, 1_000_000); // and the time put back: the one change this bound cannot see
      assert.deepEqual([statSync(big).size, statSync(big).mtimeMs, statSync(big).ino], [t0.size, t0.mtimeMs, t0.ino], "the input did its work: nothing but the bytes moved");
      return resultOf({ handoff: handoffOf(input) });
    };
    const quiet = await runTask(r.rt.deps);
    assert.notEqual(quiet.reason, "policy", "documented limit: same size, same time, same inode is not seen above the bound");
    const loud = await start();
    const big2 = join(loud.dossierRoot, "evidence", "trace.bin");
    mkdirSync(join(loud.dossierRoot, "evidence"), { recursive: true });
    writeFileSync(big2, Buffer.alloc(5 * 1024 * 1024, 1));
    loud.agent.run = (input) => { writeFileSync(big2, Buffer.alloc(5 * 1024 * 1024, 3)); utimesSync(big2, new Date(0), new Date(1000)); return resultOf({ handoff: handoffOf(input) }); };
    assert.equal((await runTask(loud.rt.deps)).reason, "policy", "a change of the time is seen");
  });

  test("a run that changes nothing is intact; what the engine itself writes during the run is no difference", async () => {
    const r = await start();
    r.agent.run = (input, n) => {
      if (n === 1) storeEvidence(r.rt.deps.dossier, "r-9999", "own.json", "{}\n"); // the engine's own writer, during the window
      return resultOf({ handoff: handoffOf(input) });
    };
    await runTask(r.rt.deps);
    const checks = events(r, CHECKED_EVENT).map((e) => (e.payload as { intact: boolean }).intact);
    assert.equal(checks.length > 1 && checks.every((x) => x), true, "every comparison of the five runs is intact");
    assert.equal(events(r, EXPECTED_EVENT).length, checks.length, "each run stored its expected state first");
  });
});

describe("a kill between the snapshot and the comparison is compared by the recovery", () => {
  /** The scheduler stops the task while the agent runs: the engine writes nothing after it, as after a kill. */
  async function killed(tamper: ((root: string) => void) | undefined): Promise<Rig> {
    const r = await start();
    const ctl = new AbortController();
    r.rt.deps.signal = ctl.signal;
    r.agent.run = (input) => { tamper?.(r.dossierRoot); ctl.abort(new Error("shutdown")); return resultOf({ exitReason: "aborted", handoff: handoffOf(input) }); };
    await assert.rejects(runTask(r.rt.deps), (e: unknown) => e instanceof RunAborted);
    assert.equal(events(r, EXPECTED_EVENT).length, 1);
    assert.equal(events(r, CHECKED_EVENT).length, 0, "nothing was compared and nothing written after the stop");
    return r;
  }

  test("a write of the dead run is found at the next start and blocks the task for a person", async () => {
    const dead = await killed((root) => writeFileSync(join(root, "notes.txt"), "evil\n"));
    const r = await dead.reopen();
    open.push(r);
    const end = await runTask(r.rt.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /notes\.txt/);
    assert.equal(r.calls.length, 0, "no agent was started");
    assert.deepEqual(lastChecked(r).added, ["notes.txt"]);
    assert.equal(lastChecked(r).recovered, true);
  });

  test("without a write the recovery finds the dossier intact and the task goes on; the comparison is made once", async () => {
    const dead = await killed(undefined);
    const r = await dead.reopen();
    open.push(r);
    await runTask(r.rt.deps);
    const recovered = events(r, CHECKED_EVENT).filter((e) => (e.payload as { recovered?: boolean }).recovered === true);
    assert.equal(recovered.length, 1);
    assert.equal((recovered[0]!.payload as { intact: boolean }).intact, true);
    assert.equal(r.calls.length > 0, true, "the task went on");
  });
});

describe("the crash handoff of the engine's own recovery is no difference, a write of the dead agent still is", () => {
  const dead = async (tamper: ((root: string) => void) | undefined): Promise<Rig> => {
    const r = await start();
    const ctl = new AbortController();
    r.rt.deps.signal = ctl.signal;
    r.agent.run = (input) => { tamper?.(r.dossierRoot); ctl.abort(new Error("shutdown")); return resultOf({ exitReason: "aborted", handoff: handoffOf(input) }); };
    await assert.rejects(runTask(r.rt.deps), (e: unknown) => e instanceof RunAborted);
    const again = await r.reopen();
    open.push(again);
    return again;
  };

  test("after recoverEngine wrote the crash handoff the task goes on", async () => {
    const r = await dead(undefined);
    await recoverEngine(r.rt.deps);
    assert.equal(filesUnder(r.dossierRoot).some((f) => f.startsWith("handoffs/") && f.endsWith("implement.json")), true, "the recovery wrote a crash handoff");
    const end = await runTask(r.rt.deps);
    assert.notEqual(end.reason, "policy", end.detail);
    assert.equal(r.calls.length > 0, true);
  });

  test("a file the dead agent added is found before the crash handoff is written, and the task is blocked", async () => {
    const r = await dead((root) => writeFileSync(join(root, "notes.txt"), "evil\n"));
    await recoverEngine(r.rt.deps);
    const end = await runTask(r.rt.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.deepEqual(lastChecked(r).added, ["notes.txt"], "the crash handoff is not listed");
    assert.equal(r.calls.length, 0);
  });
});

describe("the recovery of a task heals the journal and sweeps temp files, once", () => {
  test("a kill between the handoff and its journal lines: the lines are written at the next start, and a second start writes nothing", async () => {
    const dead = await start();
    const d = dead.rt.deps.dossier;
    mkdirSync(join(d.root, "journal.ndjson")); // the second write of storeHandoff fails after the first has been made
    const h = handoffOf({ taskId: d.taskId, runId: "r-0001" } as RunInput, { completed_steps: ["plan#1"], decisions: [{ what: "use X", why: "simple" }] });
    assert.throws(() => storeHandoff(d, JSON.stringify(h), { runId: "r-0001" }));
    rmdirSync(join(d.root, "journal.ndjson")); // the process is dead; the file system is as the kill left it
    assert.equal(readJournal(d).entries.length, 0, "the handoff is stored, its lines are not");
    assert.equal(filesUnder(d.root).some((f) => f.startsWith("handoffs/") && f.endsWith("implement.json")), true);
    const r = await dead.reopen();
    open.push(r);
    await runTask(r.rt.deps);
    assert.equal(readJournal(r.rt.deps.dossier).entries.length > 0, true, "the journal was healed");
    const healed = events(r, HEALED_EVENT).length;
    assert.equal(healed, 1);
    const lines = readFileSync(join(r.dossierRoot, "journal.ndjson"), "utf8");
    const again = await r.reopen();
    open.push(again);
    await runTask(again.rt.deps);
    assert.equal(readFileSync(join(again.dossierRoot, "journal.ndjson"), "utf8").startsWith(lines), true);
    assert.equal(events(again, HEALED_EVENT).length, 1, "the second pass had nothing to heal and wrote no event");
  });

  test("a lost lock or lease of the task: nothing is healed, nothing in the dossier is written, no agent starts", async () => {
    const dead = await start();
    const d = dead.rt.deps.dossier;
    mkdirSync(join(d.root, "journal.ndjson"));
    const h = handoffOf({ taskId: d.taskId, runId: "r-0001" } as RunInput, { completed_steps: ["plan#1"], decisions: [{ what: "use X", why: "simple" }] });
    assert.throws(() => storeHandoff(d, JSON.stringify(h), { runId: "r-0001" }));
    rmdirSync(join(d.root, "journal.ndjson"));
    const temp = join(d.root, "evidence", ".verify.json.4242-aabbcc.kiln-tmp");
    mkdirSync(join(d.root, "evidence"), { recursive: true });
    writeFileSync(temp, "half");
    const r = await dead.reopen();
    open.push(r);
    r.rt.deps.store.createTask({ id: TASK_ID, project: r.rt.deps.cfg.project.id, maxRuns: 20 }); // so that `begin` writes nothing and the loss is met at the repairs
    const before = filesUnder(r.dossierRoot);
    const lost = (): never => { throw new StoreError("LOCK_LOST", "the lock of the task was taken over"); };
    r.rt.deps.store = fencedStore(r.rt.deps.store, lost); // the right to write is gone: every write of the store throws
    await assert.rejects(runTask(r.rt.deps), (e: unknown) => e instanceof StoreError && e.code === "LOCK_LOST");
    assert.deepEqual(filesUnder(r.dossierRoot), before, "no file of the dossier was written, renamed or removed");
    assert.equal(existsSync(temp), true, "the temp file of the other process is still there");
    assert.equal(readJournal(r.rt.deps.dossier).entries.length, 0, "the journal was not healed");
    assert.equal(r.calls.length, 0);
  });

  test("temp files of a killed write are removed at the next start, once; a live engine on the same task is left alone", async () => {
    const dead = await start();
    const temp = join(dead.dossierRoot, "evidence", ".verify.json.4242-aabbcc.kiln-tmp");
    mkdirSync(join(dead.dossierRoot, "evidence"), { recursive: true });
    writeFileSync(temp, "half");
    // Someone else holds the task: its runtime cannot even open, so nothing of the sweep can reach its files.
    await assert.rejects(rig({ home: dead.home }), /already run by another engine|LOCK_HELD|held/);
    assert.equal(existsSync(temp), true, "the live engine's temp file is still there");
    const r = await dead.reopen();
    open.push(r);
    await runTask(r.rt.deps);
    assert.equal(existsSync(temp), false, "swept under the lock of the task");
    assert.deepEqual(events(r, HEALED_EVENT).map((e) => (e.payload as { swept: string[] }).swept), [["evidence/.verify.json.4242-aabbcc.kiln-tmp"]]);
    const again = await r.reopen();
    open.push(again);
    await runTask(again.rt.deps);
    assert.equal(events(again, HEALED_EVENT).length, 1, "nothing more to do the second time");
  });
});
