import { maySpawn } from "../budget/index.ts";
import type { ResolvedLimits } from "../contract/index.ts";
import { projectBreaker } from "../recovery/index.ts";
import { activeSwitch } from "../run/switches.ts";
import { breakerGate } from "../scheduler/index.ts";
import type { DispatchDeps, MayDispatch } from "../scheduler/index.ts";
import { cleanText } from "../state/clean.ts";
import type { Store, Task } from "../store/index.ts";
import type { Reporter } from "./report.ts";

export type GateOptions = {
  store: Store;
  project: string;
  home: string;
  limits: ResolvedLimits;
  clock: () => Date;
  redact: (t: string) => string;
  rep: Reporter;
};

/**
 * What stops a dispatch while the process runs, asked again at every claim, so a pause flag, a spent day or an open breaker
 * takes effect without a restart. Order: a task of another project is never claimed (the scheduler lists every project of the
 * home); pause (`isPaused`); then the breaker; then the daily budget. A task's own budget is not a reason to wait: the loop
 * blocks that task with its own reason. A change of the reason is an engine event (`dispatch.stopped`, `dispatch.resumed`),
 * so `kiln status` shows why nothing runs; the same reason is not written again at every poll.
 */
export function dispatchGates(o: GateOptions): Pick<DispatchDeps, "isPaused" | "mayDispatch"> {
  let last: string | undefined;
  const note = (reason: string | undefined): void => {
    if (reason === last) return;
    const was = last;
    last = reason;
    if (reason !== undefined) o.rep.event("dispatch.stopped", cleanText(reason, o.redact, 300));
    else if (was !== undefined) o.rep.event("dispatch.resumed", cleanText(`was stopped: ${was}`, o.redact, 300));
  };
  const check = (task: Task): MayDispatch => {
    if (task.project !== o.project) return { allow: false, reason: `task of project ${task.project}, this engine runs ${o.project}` };
    const breaker = breakerGate(projectBreaker(o.store, o.project));
    if (!breaker.allow) return breaker;
    const spend = maySpawn({ store: o.store, limits: o.limits, project: o.project, taskId: task.id, now: o.clock(), activeSwitch: () => undefined });
    if (!spend.allowed && (spend.reason === "daily_budget" || spend.reason === "spend_scan_limit")) return { allow: false, reason: `${spend.reason}: ${spend.detail}` };
    return { allow: true };
  };
  return {
    isPaused: (project) => project === o.project && activeSwitch(o.home, o.project) !== undefined,
    mayDispatch: (task) => {
      const sw = activeSwitch(o.home, o.project);
      const verdict = sw !== undefined ? ({ allow: false, reason: `paused by ${sw.name}` } as const) : check(task);
      if (task.project === o.project) note(verdict.allow ? undefined : verdict.reason);
      return verdict;
    },
  };
}
