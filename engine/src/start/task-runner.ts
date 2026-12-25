import { join } from "node:path";
import { taskDirName } from "../dossier/index.ts";
import { runTask } from "../run/loop.ts";
import type { FinalizePort } from "../run/finalize.ts";
import { openRuntime } from "../run/runtime.ts";
import type { Runtime, RuntimeOptions } from "../run/runtime.ts";
import type { RunContext } from "../scheduler/index.ts";
import type { RunControl } from "../reconciler/index.ts";
import type { Store } from "../store/index.ts";

/** The runs of this process, by task: what the reconciler's `RunControl.stop` reaches. */
export function runRegistry(): { control: RunControl; track(taskId: string, parent: AbortSignal): { signal: AbortSignal; done(): void } } {
  const active = new Map<string, AbortController>();
  return {
    control: { stop: async (taskId) => { active.get(taskId)?.abort(new Error(`the run of ${taskId} was stopped: its task left the states that run`)); } },
    track(taskId, parent) {
      const own = new AbortController();
      active.set(taskId, own);
      return { signal: AbortSignal.any([parent, own.signal]), done: () => { if (active.get(taskId) === own) active.delete(taskId); } };
    },
  };
}

export type TaskRunnerOptions = {
  store: Store;
  home: string;
  repo: string;
  baseBranch: string;
  env: RuntimeOptions["env"];
  clock: () => Date;
  notify: NonNullable<RuntimeOptions["notify"]>;
  registry: ReturnType<typeof runRegistry>;
  /** Test seam: default `openRuntime`. */
  open?: (o: RuntimeOptions) => Promise<Runtime>;
  /** The Finalize port of one task (spec 4.1): present, the loop opens the draft PR after an accept. */
  finalizePort?: (taskId: string) => Promise<FinalizePort | undefined>;
  /** Test seam: default `runTask`. */
  run?: (deps: Runtime["deps"], ctx: { signal: AbortSignal }) => Promise<unknown>;
  /** Extra runtime options (image, labels, codex pricing, allowed hosts). */
  runtime?: Partial<RuntimeOptions>;
};

/** The pool names its slots `s<N>`. */
export function slotIndexOf(slotId: string): number {
  const m = /^s(\d+)$/.exec(slotId);
  if (m === null) throw new Error(`slot ${JSON.stringify(slotId.slice(0, 40))} is not named s<N>`);
  return Number(m[1]);
}

/** The `taskFile` that intake wrote: `<home>/projects/<project>/tasks/<task dir>/task.yaml` (`initDossier`). */
export const taskFileOf = (home: string, project: string, taskId: string): string => join(home, "projects", project, "tasks", taskDirName(taskId), "task.yaml");

/**
 * `runTask` of the scheduler: the loop of one task, under the fence of its lease (`ctx.write`) on the scheduler's own store
 * handle. The slot is the pool's: a task without one does not run, and nothing falls back to a slot number of its own.
 */
export function taskRunner(o: TaskRunnerOptions): (ctx: RunContext) => Promise<void> {
  return async (ctx) => {
    if (ctx.slot === undefined) throw new Error(`task ${ctx.task.id} has no slot from the pool: it is not run`);
    const rt = await (o.open ?? openRuntime)({
      ...o.runtime, taskFile: taskFileOf(o.home, ctx.task.project, ctx.task.id), repo: o.repo, baseBranch: o.baseBranch, home: o.home, env: o.env, clock: o.clock, notify: o.notify,
      store: o.store, write: ctx.write, slotId: ctx.slot.slotId, slotIndex: slotIndexOf(ctx.slot.slotId),
    });
    const tracked = o.registry.track(ctx.task.id, ctx.signal);
    try {
      const finalize = await o.finalizePort?.(ctx.task.id);
      // The scheduler's signal (shutdown, a lost project lock, a stall) and its heartbeat reach the loop: the agent, the verify and the evaluation stop on it.
      const deps = { ...rt.deps, signal: tracked.signal, onEvent: ctx.event, ...(finalize === undefined ? {} : { finalize }) };
      await (o.run ?? ((d) => runTask(d)))(deps, { signal: tracked.signal });
    } finally {
      tracked.done();
      rt.close();
    }
  };
}
