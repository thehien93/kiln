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
  maxStdoutBytes?: number;
  clock?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };
};

export type CliOutput = { verdictText: string; costUsd?: number };

const FINAL_CODES: Record<Exclude<Final["outcome"], "ok">, EvaluateCode> = {
  budget: "budget_exceeded", rate_limited: "rate_limited", api_error: "api_error", output_invalid: "verdict_missing",
  auth: "auth_failed", config_error: "model_config", context_exceeded: "context_exceeded",
};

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
  let stopped: EvaluateCode | undefined;
  const stop = (code: EvaluateCode): void => {
    stopped ??= code;
    handle.kill("SIGKILL");
  };
  const whole = timers.setTimeout(() => stop("timed_out"), req.timeoutMs);
  let stall = timers.setTimeout(() => stop("stalled"), req.stallMs);
  const parser = createClaudeParser();
  const splitter = new LineSplitter(MAX_LINE_BYTES);
  let final: { final: Final; costUsd?: number } | undefined;
  let bytes = 0;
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
    stop("cli_crashed");
  }
  const exit = await handle.exit;
  timers.clearTimeout(whole);
  timers.clearTimeout(stall);
  return result(final, stopped, exit);
}

function result(final: { final: Final; costUsd?: number } | undefined, stopped: EvaluateCode | undefined, exit: { code: number | null; signal: string | null; startError?: string }): CliOutput {
  if (stopped !== undefined) throw new EvaluateFailure(stopped, `the evaluator run was stopped: ${stopped}`);
  if (exit.startError !== undefined) throw new EvaluateFailure("cli_not_started", `the CLI could not be started: ${oneLine(exit.startError)}`);
  if (final !== undefined) {
    const f = final.final;
    if (f.outcome !== "ok") throw new EvaluateFailure(FINAL_CODES[f.outcome], `the CLI ended with ${f.outcome}: ${oneLine(f.message ?? "")}`);
    if (f.handoffText === undefined || f.handoffText.trim() === "") throw new EvaluateFailure("verdict_missing", "the final event has no structured output");
    return { verdictText: f.handoffText, ...(final.costUsd === undefined ? {} : { costUsd: final.costUsd }) };
  }
  if (exit.code === 126 || exit.code === 127) throw new EvaluateFailure("cli_not_started", `the CLI could not be executed (exit ${exit.code})`);
  throw new EvaluateFailure("cli_crashed", `the CLI ended with ${exit.code ?? exit.signal ?? "no status"} and no result event`);
}

/** Validate the text with the loader of #25. Any problem is `verdict_invalid` (infra: same state again, spec 4.2), never a decision. */
export function readVerdict(text: string, task: Task, headSha: string): Verdict {
  try {
    return loadVerdict(text, { task, expectedHeadSha: headSha });
  } catch (e) {
    if (e instanceof ContractError) throw new EvaluateFailure("verdict_invalid", `the verdict was refused: ${oneLine(e.message)}`);
    throw e;
  }
}
