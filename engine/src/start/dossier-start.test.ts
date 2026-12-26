import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runCli } from "../cli/commands.ts";
import { CHECKED_EVENT, EXPECTED_EVENT } from "../checkpoint/index.ts";
import { initDossier, readJournal, storeHandoff } from "../dossier/index.ts";
import { PLAN, PROJECT, TASK_ID, TASK_YAML, stubWorkspace } from "../run/dossier-kit.ts";
import { openRuntime } from "../run/runtime.ts";
import type { RuntimeOptions } from "../run/runtime.ts";
import { handoffOf, resultOf } from "../run/test-kit.ts";
import { lockProjectSlots, unlockProjectSlots } from "../scheduler/index.ts";
import type { RunContext } from "../scheduler/index.ts";
import { Store } from "../store/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import { runRegistry, taskRunner } from "./task-runner.ts";

// Lesson AP: the loop that `kiln start` runs is `taskRunner` (the function engine.ts gives the scheduler) over the real `openRuntime` and
// `runTask`. Only the container edge (workspace, agent) is replaced, as in the other tests of the loop.
const ENV = { ANTHROPIC_API_KEY: "k-0123456789" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function startKit() {
  const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT });
  const dir = mkdtempSync(join(tmpdir(), "kiln-start-guard-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const planFile = join(dir, "plan-input.txt");
  writeFileSync(planFile, JSON.stringify(PLAN));
  const taskFile = join(dir, "task.yaml");
  writeFileSync(taskFile, TASK_YAML);
  const { dossier } = initDossier(home, "krun", TASK_YAML); // what intake does before the claim
  const store = Store.open(join(home, "kiln.sqlite"), { clock: () => new Date() });
  store.createTask({ id: TASK_ID, project: "krun", maxRuns: 20 });
  cleanups.push(async () => { store.close(); await fixture.cleanup(); });
  const calls: string[] = [];
  const agent = { run: (input: Parameters<typeof handoffOf>[0]) => resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"] }) }) };
  const runner = taskRunner({
    store, home, repo: fixture.project.engineGit, baseBranch: "main", env: ENV, clock: () => new Date(), notify: () => undefined, registry: runRegistry(),
    finalizePort: async () => ({ client: {} as never, knownSecrets: [] }), runtime: { planFile },
    open: async (o: RuntimeOptions) => {
      const rt = await openRuntime({ ...o, recoverSlots: { list: async () => [], destroy: async () => undefined } });
      rt.deps.workspace = stubWorkspace({});
      rt.deps.sleep = async () => undefined;
      rt.deps.makeAgent = () => ({ runtime: "claude", run: async (input) => { calls.push(input.runId); return agent.run(input); } });
      return rt;
    },
  });
  const ctx = (): RunContext => ({ task: store.getTask(TASK_ID)!, worker: "w", signal: new AbortController().signal, event: () => undefined, write: (fn) => fn(), slot: { projectId: "krun", slotId: "s1", key: "krun.s1", ports: { app: 3000 } } as unknown as RunContext["slot"] });
  const events = (type: string) => store.listEvents(TASK_ID).filter((e) => e.type === type);
  return { fixture, home, taskFile, dossier, store, runner, ctx, events, calls, agent };
}

test("the loop of `kiln start` goes through the guard: an agent that changes the dossier blocks the task as policy, never retried", async () => {
  const k = await startKit();
  k.agent.run = (input) => { writeFileSync(join(k.dossier.root, "notes.txt"), "evil\n"); return resultOf({ handoff: handoffOf(input) }); };
  await k.runner(k.ctx());
  assert.equal(k.store.getTask(TASK_ID)!.status, "BLOCKED");
  assert.equal(k.calls.length, 1);
  assert.equal(k.events(EXPECTED_EVENT).length, 1);
  const blocked = k.events("task.blocked").at(-1)!.payload as { reason: string; detail: string };
  assert.equal(blocked.reason, "policy");
  assert.match(blocked.detail, /added: notes\.txt/);
  assert.deepEqual(k.events(CHECKED_EVENT).map((e) => (e.payload as { intact: boolean }).intact), [false]);
});

test("a journal line lost by a kill is there again before the first run (the test that took the place of `recover writes again the journal lines` of parts.test.ts): the recovery of the task, not the start pass, heals it", async () => {
  const k = await startKit();
  storeHandoff(k.dossier, JSON.stringify({ ...handoffOf({ taskId: TASK_ID, runId: "r-0001" } as Parameters<typeof handoffOf>[0], { completed_steps: ["plan#1"], decisions: [{ what: "use X", why: "simple" }] }) }), { runId: "r-0001" });
  writeFileSync(join(k.dossier.root, "journal.ndjson"), ""); // the journal lines of that handoff were lost
  assert.equal(readJournal(k.dossier).entries.length, 0);
  await k.runner(k.ctx());
  assert.equal(readJournal(k.dossier).entries.some((e) => e.kind === "handoff" && e.handoff === 1), true, "the lost lines are back");
  const order = k.store.listEvents(TASK_ID).map((e) => e.type);
  assert.equal(k.events("dossier.healed").length, 1);
  assert.equal(order.indexOf("dossier.healed") < order.indexOf("dossier.expected"), true, "the lines were written again before the first run started");
  assert.equal(k.calls.length > 0, true, "the loop went on to run the agent");
});

const resume = async (k: Awaited<ReturnType<typeof startKit>>): Promise<{ code: number; out: string }> => {
  const out: string[] = [];
  const code = await runCli(["resume", k.taskFile, "--repo", k.fixture.project.engineGit, "--home", k.home], { stdout: (t) => out.push(t), stderr: (t) => out.push(t) }, { env: ENV, cwd: "/", clock: () => new Date() });
  return { code, out: out.join("") };
};

test("`kiln resume` against a task of `kiln start`: works while the scheduler holds the project (#210: it takes the task lock, not the project), and a task lock held by another process refuses it with nothing written", async () => {
  const k = await startKit();
  k.agent.run = (input) => { writeFileSync(join(k.dossier.root, "notes.txt"), "evil\n"); return resultOf({ handoff: handoffOf(input) }); };
  await k.runner(k.ctx());
  assert.equal(k.store.getTask(TASK_ID)!.status, "BLOCKED");

  const mine = lockProjectSlots(k.store, "krun"); // what `kiln start` holds while it runs the project
  const held = k.store.acquireTaskLock(`run:${TASK_ID}`);
  const refused = await resume(k);
  assert.notEqual(refused.code, 0, refused.out);
  assert.match(refused.out, /lock/);
  assert.equal(k.store.getTask(TASK_ID)!.status, "BLOCKED", "nothing was changed");
  assert.equal(k.events("dossier.accepted").length, 0);
  k.store.releaseTaskLock(held);

  const done = await resume(k);
  unlockProjectSlots(k.store, mine);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /accepted the dossier/);
  assert.notEqual(k.store.getTask(TASK_ID)!.status, "BLOCKED");
  assert.equal(k.events("dossier.accepted").length, 1);
});
