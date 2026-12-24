import { createClaudeParser } from "../adapters/agent/claude-events.ts";
import type { Final } from "../adapters/agent/parsed.ts";
import { LineSplitter } from "../adapters/agent/lines.ts";
import type { ExecFn } from "../adapters/agent/index.ts";
import { ContractError, loadVerdict } from "../contract/index.ts";
import type { Task, Verdict } from "../contract/index.ts";
import { EvaluateFailure } from "./errors.ts";
import type { EvaluateCode } from "./errors.ts";

/** One stream line of the CLI. The verdict is at most 128 KiB; the rest of the `result` event is small. */
export const MAX_LINE_BYTES = 512 * 1024;
/** All of stdout. A longer stream is cut and counts as `output_too_large` (L88: counted while reading). */
export const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

export type CliRequest = {
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  stdin: string;
  cwd: string;
  timeoutMs: number;
  /** No stdout for this long: the run is stopped as `stalled`. */
  stallMs: number;
  /** Masks the model key (and its cut parts) in everything the CLI printed, before any of it is cut or shown (L110). Required: no default. */
  redact: (text: string) => string;
  maxStdoutBytes?: number;
  clock?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };
};

type StopReason = "timed_out" | "stalled" | "output_too_large";
export type CliOutput = { verdictText: string; costUsd?: number };

const oneLine = (s: string): string => s.replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 200);

/**
 * Run the evaluator CLI through `exec` and take the verdict text from its stdout, and nothing else. Every way the
 * run can end without a verdict text is a classified EvaluateFailure (never a reject, never an accept). The last
 * `result` event decides; a stream with none is a crash, a stop we sent, or a CLI that never started.
 */
export async function runEvaluatorCli(exec: ExecFn, req: CliRequest): Promise<CliOutput> {
  const timers = req.clock ?? { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout) };
  const maxStdout = req.maxStdoutBytes ?? MAX_STDOUT_BYTES;
  const handle = await exec({ argv: req.argv, env: req.env, stdin: req.stdin, cwd: req.cwd });
  let stopped: StopReason | undefined;
  const stop = (code: StopReason): void => {
    stopped ??= code;
    handle.kill("SIGKILL");
  };
  const whole = timers.setTimeout(() => stop("timed_out"), req.timeoutMs);
  let stall = timers.setTimeout(() => stop("stalled"), req.stallMs);
  const parser = createClaudeParser();
  const splitter = new LineSplitter(MAX_LINE_BYTES);
  let final: { final: Final; costUsd?: number } | undefined;
  let bytes = 0;
  let crashed = false;
  const feed = (text: string): void => {
    let ev: unknown;
    try {
      ev = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof ev !== "object" || ev === null || Array.isArray(ev)) return;
    const p = parser.parse(ev as Record<string, unknown>);
    if (p.kind === "final" && p.final !== undefined) final = { final: p.final, ...(p.costUsd === undefined ? {} : { costUsd: p.costUsd }) };
  };
  const drain = (async (): Promise<void> => {
    for await (const chunk of handle.stdout) {
      timers.clearTimeout(stall);
      stall = timers.setTimeout(() => stop("stalled"), req.stallMs);
      bytes += chunk.length;
      if (bytes > maxStdout) { stop("output_too_large"); break; }
      for (const item of splitter.push(chunk)) if (item.kind === "line") feed(item.text);
    }
    const last = splitter.end();
    if (last !== undefined && last.kind === "unterminated" && stopped === undefined) feed(last.text);
  })();
  const sink = (async (): Promise<void> => { for await (const c of handle.stderr) void c; })();
  try {
    await Promise.all([drain, sink]);
  } catch {
    crashed = true;
  }
  const exit = await handle.exit;
  timers.clearTimeout(whole);
  timers.clearTimeout(stall);
  if (crashed && stopped === undefined) throw new EvaluateFailure("cli_crashed", "reading the CLI output failed");
  return result(final, stopped, exit, req.redact);
}

/** One literal code per outcome, so errors.test.ts sees each of them raised. */
function failed(outcome: Exclude<Final["outcome"], "ok">, m: string, c?: number): EvaluateFailure {
  switch (outcome) {
    case "budget": return new EvaluateFailure("budget_exceeded", m, c);
    case "rate_limited": return new EvaluateFailure("rate_limited", m, c);
    case "api_error": return new EvaluateFailure("api_error", m, c);
    case "output_invalid": return new EvaluateFailure("verdict_missing", m, c);
    case "auth": return new EvaluateFailure("auth_failed", m, c);
    case "config_error": return new EvaluateFailure("model_config", m, c);
    case "context_exceeded": return new EvaluateFailure("context_exceeded", m, c);
  }
}

function stoppedFailure(r: StopReason): EvaluateFailure {
  switch (r) {
    case "timed_out": return new EvaluateFailure("timed_out", "the evaluator run went over its time limit and was killed");
    case "stalled": return new EvaluateFailure("stalled", "the evaluator run fell silent and was killed");
    case "output_too_large": return new EvaluateFailure("output_too_large", "the evaluator wrote more than the output limit and was killed");
  }
}

function result(final: { final: Final; costUsd?: number } | undefined, stopped: StopReason | undefined, exit: { code: number | null; signal: string | null; startError?: string }, redact: (t: string) => string): CliOutput {
  if (stopped !== undefined) throw stoppedFailure(stopped);
  if (exit.startError !== undefined) throw new EvaluateFailure("cli_not_started", `the CLI could not be started: ${oneLine(redact(exit.startError))}`);
  if (final !== undefined) {
    const f = final.final;
    if (f.outcome !== "ok") throw failed(f.outcome, `the CLI ended with ${f.outcome}: ${oneLine(redact(f.message ?? ""))}`, final.costUsd);
    if (f.handoffText === undefined || f.handoffText.trim() === "") throw new EvaluateFailure("verdict_missing", "the final event has no structured output", final.costUsd);
    // L116: masked where it enters the engine, before the verdict is parsed, valid or not.
    return { verdictText: redact(f.handoffText), ...(final.costUsd === undefined ? {} : { costUsd: final.costUsd }) };
  }
  if (exit.code === 126 || exit.code === 127) throw new EvaluateFailure("cli_not_started", `the CLI could not be executed (exit ${exit.code})`);
  throw new EvaluateFailure("cli_crashed", `the CLI ended with ${exit.code ?? exit.signal ?? "no status"} and no result event`);
}

/** Validate the text with the loader of #25. Any problem is `verdict_invalid` (infra: same state again, spec 4.2), never a decision. */
export function readVerdict(text: string, task: Task, headSha: string, redact: (t: string) => string): Verdict {
  try {
    return loadVerdict(text, { task, expectedHeadSha: headSha });
  } catch (e) {
    if (e instanceof ContractError) throw new EvaluateFailure("verdict_invalid", `the verdict was refused: ${oneLine(redact(e.message))}`);
    throw e;
  }
}
