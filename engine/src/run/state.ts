import { AgentInputError } from "../adapters/agent/index.ts";
import { isConfigError, isPolicyError } from "../checkpoint/index.ts";
import type { Store } from "../store/index.ts";
import { StoreError } from "../store/index.ts";
import type { TaskEnd } from "./types.ts";

export const TASK_BLOCKED = "task.blocked";
export const TASK_COMPLETED = "task.completed";

/** Records the end of a task in the store: BLOCKED or AWAIT_HUMAN, with the reason as an event. `paused` changes nothing. */
export function recordEnd(store: Store, taskId: string, end: TaskEnd): TaskEnd {
  if (end.status === "blocked") {
    store.setTaskStatus(taskId, "BLOCKED");
    store.appendEvent({ taskId, type: TASK_BLOCKED, payload: { reason: end.reason, detail: end.detail } });
  } else if (end.status === "done") {
    store.setTaskStatus(taskId, "AWAIT_HUMAN");
    store.appendEvent({ taskId, type: TASK_COMPLETED, payload: { reason: end.reason, detail: end.detail } });
  }
  return end;
}

/** The end a task already has in the store, so running it again does not spawn anything. */
export function storedEnd(store: Pick<Store, "getTask" | "listEvents">, taskId: string): TaskEnd | undefined {
  const status = store.getTask(taskId)?.status;
  if (status !== "BLOCKED" && status !== "AWAIT_HUMAN") return undefined;
  const type = status === "BLOCKED" ? TASK_BLOCKED : TASK_COMPLETED;
  const e = store.listEvents(taskId).filter((x) => x.type === type).at(-1);
  const p = (e?.payload ?? {}) as { reason?: string; detail?: string };
  return { status: status === "BLOCKED" ? "blocked" : "done", reason: p.reason ?? "unknown", detail: p.detail ?? "" };
}

/** Finish a run unless it is already finished (an error path can arrive here after the normal one). */
export function closeRun(store: Store, runId: number, outcome: string): void {
  if (store.getRun(runId)?.endedAt === null) store.finishRun(runId, outcome);
}

const BUG_CODES = new Set<string>(["INVALID_ARGUMENT", "TASK_NOT_FOUND", "RUN_NOT_FOUND", "TASK_EXISTS", "SCHEMA_TOO_NEW"]);

export type Failure = { kind: "policy" | "config" | "infra" | "bug"; message: string };

/**
 * Sorts an error thrown inside a run. Policy (hostile or corrupt content) and config (a wrong ref, argument or token setup of the engine) block the task, each with its own reason. A mistake of the
 * engine itself (wrong argument, failed assertion, store constraint) is a bug and propagates. Everything else
 * (docker, git, disk, verify infrastructure, a push that failed) is infrastructure: retried with backoff, and
 * bounded by `max_infra_retries`, so an agent that fakes such an error cannot make the loop retry forever.
 */
export function classifyError(e: unknown): Failure {
  const message = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 500) : String(e).slice(0, 500);
  if (isPolicyError(e)) return { kind: "policy", message };
  if (isConfigError(e)) return { kind: "config", message };
  const code = (e as { code?: unknown } | null)?.code;
  const bug = e instanceof AgentInputError || e instanceof TypeError || e instanceof RangeError || code === "ERR_ASSERTION"
    || (e instanceof StoreError && BUG_CODES.has(e.code));
  return { kind: bug ? "bug" : "infra", message };
}
