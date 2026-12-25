import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { recoverCrashedRuns } from "../checkpoint/index.ts";
import { refTip } from "./facts.ts";
import { runTask } from "./loop.ts";
import { OOPS_EVENT, OOPS_ROLE } from "./oops.ts";
import { broken, events, isRepair, open } from "./oops-kit.ts";
import { recoverEngine } from "./recovery.ts";
import { REF, TASK_ID } from "./test-kit.ts";
import type { Env } from "./test-kit.ts";

afterEach(() => { for (const e of open.splice(0)) e.close(); });

const LOG = "npm ERR! build failed\nERR 404 left@1.0.0 is not in the registry\n";
const PERSON = "A person can: fix the setup at the base branch (the command fails there too, so it is the environment and not this task), merge that fix, and start the task again";
const PACKAGES = "It adds or changes these packages, which only a person can check against the registry: left@1.0.1.";
const ON_BRANCH = (h: string): string => `The repair run changed the task branch: its commit ${h} is on it, and the failure remains. ${PACKAGES} ${PERSON}; read that commit first, and reset the branch to the commit before it if it is not wanted.`;
const STOPPED = (h: string, s: string): string => `The repair run was checked and kept, but the push of the task branch ended as ${s}: someone else moved the branch, a person must decide\nThe repair run made a commit ${h} on the local task branch, checked, but it was NOT pushed (${s}: someone else moved the remote branch) and setup did not run on it. ${PACKAGES} ${PERSON}; decide first what the remote branch should be.`;

describe("the message of the BLOCKED end, word for word, in each of the six push results (setup fails again after the commit)", () => {
  const cases: Array<[string, (h: string) => string]> = [
    ["pushed", ON_BRANCH], ["unchanged", ON_BRANCH], ["net", ON_BRANCH],
    ["foreign", (h) => STOPPED(h, "foreign")], ["missing", (h) => STOPPED(h, "missing")], ["lease_failed", (h) => STOPPED(h, "lease_failed")],
  ];
  for (const [status, text] of cases) {
    test(status === "net" ? "a network error on the push" : `push ${status}`, async () => {
      const { e } = await broken();
      if (status === "net") { e.pushError = Object.assign(new Error("remote down"), { code: "ECONNRESET" }); e.pushErrorCount = 1; } else e.pushStatus = status as Env["pushStatus"];
      e.setupFails = () => true;
      const end = await runTask(e.deps);
      assert.deepEqual([end.status, end.reason], ["blocked", "setup_failed"]);
      const head = (events(e, OOPS_EVENT)[0]!.payload as { head: string }).head;
      assert.equal(end.detail, `${LOG}${text(head.slice(0, 12))}`);
    });
  }
});

/** A kill: the task goes on forever at this point, as if the process had died there. */
const never = (): Promise<never> => new Promise(() => undefined);
type Point = { name: string; install: (e: Env, reached: () => void) => void };
const points: Point[] = [
  { name: "after the commit, before the check", install: (e, reached) => {
    const real = e.deps.workspace.checkpoint;
    e.deps.workspace.checkpoint = async (req) => req.assignedSha !== e.base || !isRepairRun(e, req.runId) ? await real(req)
      : await real({ ...req, beforePush: async () => { reached(); await never(); } });
  } },
  { name: "the check refused, before the commit is taken off the branch", install: (e, reached) => {
    const real = e.deps.workspace.checkpoint;
    e.deps.workspace.checkpoint = async (req) => !isRepairRun(e, req.runId) ? await real(req)
      : await real({ ...req, beforePush: async (h) => { try { await req.beforePush?.(h); } catch { reached(); await never(); } } });
  } },
  { name: "after the commit is taken off, before the refusal is written", install: (e, reached) => {
    const real = e.store.appendEvent.bind(e.store);
    e.store.appendEvent = ((ev: Parameters<typeof real>[0]) => { if (ev.type === OOPS_EVENT) { reached(); throw new Error("killed"); } return real(ev); }) as typeof e.store.appendEvent;
  } },
];
const isRepairRun = (e: Env, label: string): boolean => e.calls.agent.some((i) => isRepair(i.brief) && i.brief.includes(`# Repair run ${label}`));

describe("a kill around the refusal of the oops run, then the REAL recovery: the refused commit never becomes a checkpoint", () => {
  for (const p of points) {
    test(p.name, async () => {
      const { e } = await broken();
      e.checkpointFiles = (req) => (req.handoff?.summary === "environment repair" ? { Makefile: "setup:\n\tevil\n" } : { [`f-${req.runId}`]: "x\n" });
      let hit!: () => void;
      const reached = new Promise<void>((r) => { hit = r; });
      p.install(e, hit);
      void runTask(e.deps).catch(() => undefined);
      await Promise.race([reached, new Promise((_, rej) => setTimeout(() => rej(new Error("the kill point was not reached")), 20_000).unref())]);
      const ctx = {
        project: e.git, store: e.deps.store, clock: e.deps.clock, tmpDir: e.deps.tmpDir, outputPaths: [], home: e.home, redact: (t: string) => t,
        pushFor: () => { throw new Error("the recovery must not push anything of an oops run"); },
        slots: { list: async () => [], destroy: async () => undefined },
      };
      await recoverEngine({ startup: async () => await recoverCrashedRuns(ctx), store: e.deps.store, agentEnv: e.deps.agentEnv }, { root: mkdtempSync(join(tmpdir(), "kiln-sweep-")) });
      assert.equal(e.calls.pushes.length, 0, "nothing was pushed");
      assert.equal(e.store.listRuns(TASK_ID).filter((r) => r.role === OOPS_ROLE && r.endedAt === null).length, 0, "the run row is closed");
      // The next start settles the run: the bad commit is taken off the branch, once, and no second run is made.
      e.deps.signal = new AbortController().signal;
      const end = await runTask(e.deps);
      assert.deepEqual([end.status, end.reason], ["blocked", "setup_failed"], end.detail);
      const tip = await refTip(e.git.engineGit, REF);
      assert.equal(tip === null || tip === e.base, true, `the branch is back where it was (absent or at base), not at the refused commit: ${tip}`);
      assert.equal(e.calls.pushes.length, 0);
      assert.equal(e.store.listRuns(TASK_ID).filter((r) => r.role === OOPS_ROLE).length, 1);
      assert.equal(e.calls.agent.filter((i) => isRepair(i.brief)).length, 1);
      assert.equal(events(e, OOPS_EVENT).every((x) => (x.payload as { phase: string }).phase === "refused"), true, "never adopted");
    });
  }
});
