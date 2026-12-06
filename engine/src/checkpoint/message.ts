import { CheckpointError } from "./errors.ts";

export const WIP_CRASH_STEP = "wip-crash";
const STEP = /^[A-Za-z0-9][A-Za-z0-9._#-]{0,63}$/;
const TASK = /^[a-z0-9][a-z0-9._-]*#[A-Za-z0-9._-]+(@v[0-9]+)?$/;
const RUN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_STEPS = 100;

export interface CheckpointMessage {
  taskId: string;
  runId: string;
  /** Steps the validated handoff declares done, or [WIP_CRASH_STEP]. */
  steps: readonly string[];
}

/** Steps for the Kiln-Step trailer: each one a plain id (no newline, comma or colon), no duplicates. */
export function checkSteps(steps: readonly string[]): string[] {
  if (steps.length > MAX_STEPS) throw new CheckpointError("BAD_STEP_ID", `more than ${MAX_STEPS} steps declared`);
  const out: string[] = [];
  for (const s of steps) {
    if (!STEP.test(s)) throw new CheckpointError("BAD_STEP_ID", `step id is not usable in a trailer: ${JSON.stringify(s.slice(0, 40))}`);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * The whole commit message. It holds nothing the agent wrote: the subject and the three trailers are built from
 * the engine's own task and run ids and the ids of the steps in the validated handoff.
 */
export function buildMessage(m: CheckpointMessage): string {
  if (!TASK.test(m.taskId)) throw new CheckpointError("BAD_REQUEST", "task id has an unexpected shape");
  if (!RUN.test(m.runId)) throw new CheckpointError("BAD_REQUEST", "run id has an unexpected shape");
  const steps = checkSteps(m.steps);
  const lines = [`kiln: checkpoint ${m.runId}`, "", `Kiln-Task: ${m.taskId}`, `Kiln-Run: ${m.runId}`];
  // Spec 5.5: the trailer lists the steps declared done. A run that declared none has no Kiln-Step line.
  if (steps.length > 0) lines.push(`Kiln-Step: ${steps.join(", ")}`);
  return `${lines.join("\n")}\n`;
}

/** Trailers of a message built by buildMessage. Returns undefined for anything else. */
export function parseTrailers(message: string): { task: string; run: string; steps: string[] } | undefined {
  const lines = message.replace(/\n$/, "").split("\n");
  if (lines.length < 4 || lines[1] !== "" || !/^kiln: checkpoint /.test(lines[0] ?? "")) return undefined;
  const get = (k: string, l: string | undefined): string | undefined => (l?.startsWith(`${k}: `) ? l.slice(k.length + 2) : undefined);
  const task = get("Kiln-Task", lines[2]);
  const run = get("Kiln-Run", lines[3]);
  const step = get("Kiln-Step", lines[4]);
  if (task === undefined || run === undefined || lines.length > 5 || (lines.length === 5 && step === undefined)) return undefined;
  return { task, run, steps: step === undefined ? [] : step.split(", ") };
}
