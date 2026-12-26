import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { loadTask, resolveLimits } from "../contract/index.ts";
import type { Limits } from "../state/index.ts";
import type { Step } from "../resume/head.ts";
import { cleanText } from "../state/clean.ts";
import { oneLine } from "../run/switches.ts";
import { Store, StoreError } from "../store/index.ts";
import type { TaskLock } from "../store/index.ts";

/** Test seams of the acts of a person on a task (`kiln resume`, `kiln abandon`). Production gives none. */
export type ActSeams = {
  /** Called at each named step of the act: a test kills the process, or moves the branch, right here. */
  onStep?: (step: Step) => Promise<void> | void;
  /** Where the head of the branch is fetched from, in place of the remote of project.yaml (a bare repository of a test). */
  remoteUrl?: string;
  sleep?: (ms: number) => Promise<void>;
};


export const LOCK_TRIES = 5;
export const LOCK_WAIT_MS = 200;

/** A message for the person: sanitized, redacted, cut at a length that holds a reason with two commit ids, and folded to one line. */
export const shown = (text: string, redact: (t: string) => string, max = 1500): string => cleanText(text, redact, max).replaceAll("\n", " ");

/** The doer of an act, named in `human.intervention` the way `kiln breaker reset` names it. */
export const doerOf = (env: Readonly<Record<string, string | undefined>>): string => oneLine(env["KILN_USER"] ?? env["USER"] ?? "unknown");

export const projectIdOf = (taskId: string): string => taskId.split("#")[0]!;

/** The limits the table is asked with. Counters are reset by a resume, so these only matter to the rows that compare against them; without a project the defaults of the engine. */
export function limitsOf(l: { max_attempts: number; max_infra_retries: number; max_merge_laps: number } | undefined): Limits {
  const r = l ?? resolveLimits({});
  return { maxAttempts: r.max_attempts, maxInfra: r.max_infra_retries, maxMergeLaps: r.max_merge_laps };
}

/** The id the person means: a `task.yaml` gives its `task_id`, anything else is the id as `kiln status` prints it. */
export function taskIdOf(target: string): string {
  if (!/\.ya?ml$/.test(target)) return target;
  return loadTask(readFileSync(target, "utf8")).task_id;
}

export const homeOf = (flag: string | undefined, env: Readonly<Record<string, string | undefined>>): string => flag ?? env["KILN_HOME"] ?? join(homedir(), ".kiln");

/** The database of the home, or a message for the person. The command never creates a database: a home without one has no task. */
export function openStore(home: string, clock: () => Date): Store | string {
  const path = join(home, "kiln.sqlite");
  return existsSync(path) ? Store.open(path, { clock }) : `no database at ${oneLine(path)}: nothing has run in this home`;
}

/**
 * Runs `fn` with the task lock. The reconciler takes the lock of every task for a moment on each tick, so a held lock is retried a few times
 * (holding nothing while it waits); after that the holder is named and `fn` never ran.
 */
export async function withActLock<T>(store: Store, taskId: string, seams: ActSeams, fn: (lock: TaskLock, signal: AbortSignal) => Promise<T>): Promise<T | { locked: string }> {
  const wait = seams.sleep ?? ((ms: number) => sleepFor(ms));
  for (let n = 1; ; n++) {
    let started = false;
    try {
      // `kiln run` holds `run:<id>` for the whole run, `kiln start` and the reconciler hold the task lock itself: both must be free.
      return await store.withTaskLock(`run:${taskId}`, () => store.withTaskLock(taskId, (lock, signal) => { started = true; return fn(lock, signal); }));
    } catch (e) {
      if (started || !(e instanceof StoreError) || e.code !== "LOCK_HELD") throw e;
      if (n >= LOCK_TRIES) return { locked: `${shown(e.message, (t) => t, 300)}: another engine process works on this task; nothing was changed` };
      await wait(LOCK_WAIT_MS);
    }
  }
}
