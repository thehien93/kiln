import { makeEnv, handoffOf, resultOf, TASK_ID } from "./test-kit.ts";
import type { Env, Options, Script } from "./test-kit.ts";
import { pnpmLock } from "./oops-fixtures.ts";

/** Shared setup of the oops tests that run through `runTask`. */
export const open: Env[] = [];
export const pkg = (v = "^1.0.0"): string => `${JSON.stringify({ name: "x", version: "1.0.0", dependencies: { left: v } }, null, 2)}\n`;
export const BASE_FILES = { "package.json": pkg(), "pnpm-lock.yaml": pnpmLock("1.0.0"), Makefile: "setup:\n\ttrue\n" };
export const isRepair = (brief: string): boolean => brief.includes("# Repair run");
export const events = (e: Env, type: string) => e.store.listEvents(TASK_ID).filter((x) => x.type === type);
export const snap = (e: Env): string => JSON.stringify([e.store.listEvents(TASK_ID), e.store.getTask(TASK_ID), e.store.listRuns(TASK_ID)]);

/** A project whose `setup` fails at base and passes on every other commit; the repair run bumps `left`. */
export async function broken(o: Options = {}): Promise<{ e: Env; ctl: AbortController }> {
  const e = await makeEnv({ steps: 3, setup: "make setup", baseFiles: BASE_FILES, ...o });
  open.push(e);
  const ctl = new AbortController();
  e.deps.signal = ctl.signal;
  e.setupFails = (sha) => sha === e.base;
  e.deps.setupRunner = async (req) => ({ passed: req.sha !== e.base, logTail: "ERR 404 left@1.0.0 is not in the registry" });
  const script: Script = (i) => resultOf({ handoff: handoffOf(i, isRepair(i.brief) ? {} : { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
  e.script = script;
  e.checkpointFiles = (req) => (req.handoff?.summary === "environment repair" ? { "package.json": pkg("^1.0.1"), "pnpm-lock.yaml": pnpmLock("1.0.1") } : { [`f-${req.runId}`]: "x\n" });
  return { e, ctl };
}

