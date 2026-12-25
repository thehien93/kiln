import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { RunInput } from "../adapters/agent/index.ts";
import { contractVersion, readPlan } from "../dossier/index.ts";
import type { Store } from "../store/index.ts";
import { currentContract, mustContract } from "./contract-current.ts";
import { recoverCrashedRuns } from "../checkpoint/index.ts";
import { RunAborted } from "./abort.ts";
import { CONTRACT_REVIEWED_EVENT } from "./contract-review.ts";
import { briefFor } from "./brief.ts";
import { runTask } from "./loop.ts";
import { REPLAN_EVENT, VERSION_EVENT, replanPending, stepFloor } from "./replan.ts";
import { TASK_ID, handoffOf, makeEnv, planWith, resultOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

// A kill at each of the three points of a re-plan (the version event, the plan file, the contract file) and then the next start: every reader of
// the contract sees the same version at every moment, the re-plan is finished or made again, one attempt is counted for it, and no half version stays.
const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const events = (e: Env, type: string) => e.store.listEvents(TASK_ID).filter((x) => x.type === type);
const isPlan = (i: RunInput): boolean => i.stage === "plan";
/** The engine dies here: `RunAborted` is the one error that the loop passes up without counting or writing anything. */
class Killed extends RunAborted {}
let readerCalls = 0;

function replanning(): Script {
  let implement = 0;
  let planned = 0;
  return (i) => {
    // A planner never answers the same twice: the plan made again after a kill differs from the half one on disk.
    if (isPlan(i)) return resultOf({ plan: { ...planWith(2), definition_of_done: `Done, plan ${(planned += 1)}.` } });
    implement += 1;
    return resultOf({ handoff: handoffOf(i, implement === 1 ? { status: "replan", blocker: "the API changed", completed_steps: ["plan#1"] } : { status: "done", completed_steps: ["plan#1", "plan#2"] }) });
  };
}

type Point = "version-event" | "plan-file" | "contract-file";

/** The store of the deps, killing the engine at `point` (the write that follows the point never happens). */
function killAt(e: Env, point: Point): { disarm: () => void } {
  const real = e.deps.store;
  let armed = true;
  const dir = join(e.deps.dossier.root, "contract.v2.md");
  if (point === "plan-file") mkdirSync(dir); // the write of the contract file fails after plan.v2.json is written
  e.deps.store = new Proxy(real, {
    get(target, prop) {
      const v = target[prop as keyof Store];
      if (typeof v !== "function") return v;
      const fn = (v as (...a: unknown[]) => unknown).bind(target);
      if (prop === "appendEvent" && point === "version-event") {
        return (...args: unknown[]) => {
          const r = fn(...args);
          if (armed && (args[0] as { type?: string }).type === VERSION_EVENT) throw new Killed("kill");
          return r;
        };
      }
      if (prop === "getTask" && point === "contract-file") {
        return (...args: unknown[]) => {
          if (armed && existsSync(join(e.deps.dossier.root, "contract.v2.md"))) throw new Killed("kill");
          return fn(...args);
        };
      }
      return fn;
    },
  });
  return { disarm: () => { armed = false; e.deps.store = real; if (point === "plan-file") rmdirSync(dir); } };
}

/** The real recovery of the engine start, on the state that the code left behind. */
async function recover(e: Env): Promise<void> {
  const ctx = {
    project: e.git, store: e.deps.store, clock: e.deps.clock, tmpDir: e.deps.tmpDir, outputPaths: [], home: e.home, redact: (t: string) => t,
    pushFor: () => { throw new Error("nothing is pushed by the recovery of a re-plan"); },
    slots: { list: async () => [], destroy: async () => undefined },
  };
  await recoverCrashedRuns(ctx);
}
const ledger = (e: Env): string => JSON.stringify({ runs: e.store.listRuns(TASK_ID).map((r) => [r.id, r.role, r.endedAt === null ? "open" : "closed"]), attempts: e.store.getTask(TASK_ID)!.attempts, infra: e.store.getTask(TASK_ID)!.infra, costs: events(e, "run.cost").length });

/** Every reader of the contract, in one place: they must name the same version. */
async function readers(e: Env): Promise<Record<string, number | string>> {
  const d = e.deps;
  const c = currentContract(d.store, d.dossier, TASK_ID);
  const brief = await briefFor(d, { label: `r-${String(9000 + (readerCalls += 1)).padStart(4, "0")}`, attempt: 1, previousHandoffInvalid: false }, null);
  const v2 = existsSync(join(d.dossier.root, "contract.v2.md")) && existsSync(join(d.dossier.root, "plan.v2.json")) ? readFileSync(join(d.dossier.root, "contract.v2.md"), "utf8") : undefined;
  const seenInBrief = v2 !== undefined && brief.includes(v2) ? 2 : 1;
  return {
    current: c?.version ?? 0, must: mustContract(d.store, d.dossier, TASK_ID).version, planSteps: c?.plan.steps.length ?? 0,
    briefVersion: seenInBrief, dossier: contractVersion(d.dossier), newestPlan: readPlan(d.dossier)?.steps.length ?? 0,
  };
}

describe("a kill during a re-plan", () => {
  for (const [point, version] of [["version-event", 1], ["plan-file", 1], ["contract-file", 2]] as const) {
    test(`after ${point}: all readers agree (version ${version}), the next start finishes the re-plan, one attempt, no half version`, async () => {
      const e = await makeEnv({ steps: 3 });
      open.push(e);
      e.script = replanning();
      const kill = killAt(e, point);
      const first = await runTask(e.deps).then((end) => end, (err: unknown) => err);
      assert.ok(first instanceof Error || (first as { status: string }).status !== "done", "the engine did not get through the re-plan");
      kill.disarm();
      const have = (n: string): boolean => existsSync(join(e.deps.dossier.root, n));
      assert.deepEqual([have("plan.v2.json"), have("contract.v2.md")], point === "version-event" ? [false, false] : point === "plan-file" ? [true, false] : [true, true], "the kill left exactly this state on disk");
      assert.equal(events(e, VERSION_EVENT).length, 1, "the version was announced before any file");
      const afterKill = ledger(e);
      await recover(e);
      const once = ledger(e);
      await recover(e);
      assert.equal(ledger(e), once, "a second recovery changes nothing");
      assert.deepEqual(e.store.listOpenRuns(), [], "the recovery left no run open");
      assert.equal(JSON.parse(once).attempts, JSON.parse(afterKill).attempts, "the recovery counts no attempt");
      const r = await readers(e);
      assert.deepEqual([r["current"], r["must"], r["briefVersion"], r["dossier"]], [version, version, version, version], `readers after the kill: ${JSON.stringify(r)}`);
      assert.equal(r["planSteps"], r["newestPlan"], "the plan that every reader gets is the same");
      assert.equal(replanPending(e.deps), version === 1, "a re-plan is owed exactly when version 2 did not come out whole");
      if (version === 1) assert.equal(stepFloor(e.deps), 0);
      const end = await runTask(e.deps);
      assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
      const after = await readers(e);
      assert.deepEqual([after["current"], after["must"], after["dossier"]], [2, 2, 2]);
      assert.equal(existsSync(join(e.deps.dossier.root, "plan.v2.json")) && existsSync(join(e.deps.dossier.root, "contract.v2.md")), true, "version 2 is whole");
      assert.equal(contractVersion(e.deps.dossier), 2, "and there is no version 3");
      assert.match(readFileSync(join(e.deps.dossier.root, "contract.v2.md"), "utf8"), /plan#2/);
      assert.equal(e.store.getTask(TASK_ID)!.attempts, 1, "the re-plan is counted once");
      const runs = e.store.listRuns(TASK_ID);
      assert.equal(new Set(runs.map((x) => x.id)).size, runs.length);
      assert.deepEqual(runs.filter((x) => x.endedAt === null), [], "every run is closed at the end");
      assert.equal(events(e, CONTRACT_REVIEWED_EVENT).length, point === "contract-file" ? 1 : 2, "the contract review of a re-plan that must be made again is paid again, one that was whole is not");
      assert.equal(events(e, REPLAN_EVENT).length, 1, "one request");
      assert.equal(replanPending(e.deps), false);
    });
  }
});
