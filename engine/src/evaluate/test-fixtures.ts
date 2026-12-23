import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { ExecExit, ExecFn } from "../adapters/agent/index.ts";
import type { Task, Verdict } from "../contract/index.ts";

export const SHA = "b".repeat(40);
export const TASK: Task = {
  task_id: "demo#1", type: "bugfix", title: "Fix RSVP encoding", objective: "Emoji names survive.",
  acceptance_criteria: ["Emoji names are stored intact", "Long names are accepted"], constraints: [],
  verification: { required: ["V1"] }, readiness: "ready",
};

export const acceptVerdict = (head: string = SHA): Verdict => ({
  task_id: "demo#1", head_sha: head, agent: { runtime: "claude", model: "claude-opus-4-1" }, decision: "accept",
  criteria: { functional: "pass", scope: "pass", tests: "pass", code_quality: "pass" },
  acceptance_criteria: [
    { ac_index: 1, status: "pass", evidence: "Submitted an emoji name in the form; the list shows it intact." },
    { ac_index: 2, status: "pass", evidence: "A 255 character name was accepted and shown." },
  ],
  findings: [],
});

/** The stream of a run that ends well: the `result` event of Claude 2.1.336 (captured shape) with a structured output. */
export function resultLine(structured: unknown, over: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: structured, total_cost_usd: 0.01, session_id: "s", usage: {}, ...over });
}

export function fixtureLines(name: string): string[] {
  return readFileSync(new URL(`../adapters/agent/fixtures/${name}`, import.meta.url), "utf8").split("\n").filter((l) => l !== "");
}

export type FakeRun = { lines?: readonly string[]; chunks?: readonly (string | Buffer)[]; exit?: Partial<ExecExit>; hang?: boolean; delayMs?: number };

/** An ExecFn that plays a canned stdout. `hang` never ends until killed, like a stalled CLI. */
export function fakeExec(run: FakeRun, seen: { killed: string[]; req?: unknown } = { killed: [] }): ExecFn {
  return async (req) => {
    seen.req = req;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let resolveExit!: (e: ExecExit) => void;
    const exit = new Promise<ExecExit>((r) => { resolveExit = r; });
    const finish = (e: ExecExit): void => { stdout.end(); stderr.end(); resolveExit(e); };
    setImmediate(() => {
      for (const c of run.chunks ?? (run.lines ?? []).map((l) => `${l}\n`)) stdout.write(c);
      if (run.hang !== true) finish({ code: 0, signal: null, ...run.exit });
    });
    return { stdout, stderr, exit, kill: (s) => { seen.killed.push(s); finish({ code: null, signal: s }); } };
  };
}
