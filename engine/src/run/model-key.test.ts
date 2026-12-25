import { reserve } from "./perform.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { createClaudeRunner } from "../adapters/agent/index.ts";
import type { ExecFn } from "../adapters/agent/index.ts";
import { fixture } from "../adapters/agent/test-kit.ts";
import { AGENT_EVENT } from "../checkpoint/index.ts";
import type { Handoff } from "../contract/index.ts";
import { readAllHandoffs } from "../dossier/index.ts";
import { runAgent } from "./agent.ts";
import { runTask } from "./loop.ts";
import { TASK_ID, handoffOf, makeEnv, seedRunning, planWith, resultOf } from "./test-kit.ts";
import type { Env } from "./test-kit.ts";

// The model key is in the env of the agent, so the agent can print it. These tests follow it on each way out:
// the events in the store, the result, a valid handoff or plan, and the crash handoff the engine writes itself.

/** Like a model key: no part of it stands twice. Built here: the secret scan must not find a literal. */
const KEY = ["sk", "ant", "api03", createHash("sha512").update("kiln").digest("base64url")].join("-");
/** Longer than any model key today: `[redacted]` is then so much shorter that masking pulls the start of a kept text into view. */
const LONG_KEY = `${KEY}${["a", "b", "c", "d"].map((x) => createHash("sha512").update(x).digest("hex")).join("")}`;
const PART = 16;

/** The parts of the key, plain or as base64, that a text still holds. */
function leaks(text: string, key = KEY): string[] {
  const forms = [key, ...[0, 1, 2].map((lead) => Buffer.concat([Buffer.alloc(lead), Buffer.from(key)]).toString("base64").slice(4, -4))];
  return forms.flatMap((f) => Array.from({ length: f.length - PART + 1 }, (_, i) => f.slice(i, i + PART)).filter((p) => text.includes(p)));
}
function clean(text: string, what: string, key = KEY): void {
  assert.deepEqual(leaks(text, key).slice(0, 1), [], `${what} holds a part of the key`);
}

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(key = KEY): Promise<Env> {
  const e = await makeEnv({ steps: 1 });
  open.push(e);
  e.deps = { ...e.deps, agentEnv: { ANTHROPIC_API_KEY: key } };
  return e;
}

type Out = { stdout?: readonly string[]; stderr?: readonly string[]; startError?: string; throws?: string };
/** A process that only prints: the chunks come out exactly as given. */
function printing(o: Out): ExecFn {
  const stream = async function* (parts: readonly string[] = []): AsyncGenerator<Uint8Array> { for (const p of parts) yield Buffer.from(p); };
  return async () => {
    if (o.throws !== undefined) throw new Error(o.throws);
    const exit = o.startError === undefined ? { code: 0, signal: null } : { code: null, signal: null, startError: o.startError };
    return { stdout: stream(o.stdout), stderr: stream(o.stderr), exit: Promise.resolve(exit), kill: () => undefined };
  };
}

/** One run of the real adapter and the real recorder over what the process prints. */
async function runOver(o: Out, stage: "implement" | "plan" = "implement", key = KEY) {
  const e = await env(key);
  seedRunning(e, 20);
  const deps = { ...e.deps, makeAgent: (exec: ExecFn) => createClaudeRunner({ exec, killGraceMs: 60 }), workspace: { ...e.deps.workspace, agentExec: printing(o) } };
  const reserved = reserve(e.deps, stage);
  if ("status" in reserved) throw new Error(`the budget gate refused the run: ${reserved.detail}`);
  const result = await runAgent(deps, { runId: reserved.id, label: "r-0001", brief: "b", startedAt: e.deps.now(), stage });
  const events = e.store.listEvents(TASK_ID).filter((x) => x.type === AGENT_EVENT).map((x) => String(x.payload));
  return { result, events };
}

/** A real capture of the CLI whose final event carries `structured`. */
function finalWith(structured: unknown): string[] {
  const lines = readFileSync(fixture("claude-2.1.336-success.jsonl"), "utf8").split("\n").filter((l) => l !== "");
  const last = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
  return [...lines.slice(0, -1), JSON.stringify({ ...last, structured_output: structured })].map((l) => `${l}\n`);
}

describe("a model key that the agent prints", () => {
  test("a valid handoff with the key in it is accepted without the key", async () => {
    const h = handoffOf({ taskId: TASK_ID, runId: "r-0001" } as never, { status: "blocked", blocker: `the key ${KEY} is refused`, summary: `used ${KEY}`, notes: [`n ${Buffer.from(KEY).toString("base64")}`] });
    const { result } = await runOver({ stdout: finalWith(h) });
    assert.equal(result.exitReason, "finished", result.detail);
    assert.deepEqual([result.handoff?.blocker, result.handoff?.summary], ["the key [redacted] is refused", "used [redacted]"]);
    clean(JSON.stringify(result), "the result");
  });

  test("a valid plan with the key in it is accepted without the key", async () => {
    const plan = { ...planWith(1), definition_of_done: `Done with ${KEY}.` };
    const { result } = await runOver({ stdout: finalWith(plan) }, "plan");
    assert.equal(result.exitReason, "finished", result.detail);
    assert.equal(result.plan?.definition_of_done, "Done with [redacted].");
    clean(JSON.stringify(result), "the result");
  });

  test("a line too long to keep is cut inside the key: the recorded event holds no part of it", async () => {
    for (const keep of [20, 60, KEY.length - 1]) {
      // The recorder keeps the last 4096 characters of a line that passes 1 MiB: `keep` of them are the end of the key.
      const { events } = await runOver({ stdout: ["x".repeat(1024 * 1024), `${KEY}${"y".repeat(4096 - keep)}`, "\n"] });
      assert.equal(events.length, 1);
      assert.match(events[0]!, /\[redacted\]yyyy/, "the part is masked with the same mark, the rest of the line is kept");
      clean(events[0]!, `an event cut ${keep} characters before the end of the key`);
    }
  });

  test("masked first, cut after: the recorded event, the stderr tail and the text of an event end in the mark", async () => {
    // The key starts three characters before each cut. The other order would leave fewer than 8 characters of
    // it, too few for the part rule, so only the order can turn these red.
    const lines = readFileSync(fixture("claude-2.1.336-success.jsonl"), "utf8").split("\n").filter((l) => l !== "");
    const last = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
    delete last.structured_output;
    const final = JSON.stringify({ ...last, is_error: true, result: `${"z".repeat(497)}${KEY}` }); // an error keeps its text
    const { events, result } = await runOver({ stdout: [`${"z".repeat(997)}${KEY}\n`, ...lines.slice(0, -1).map((l) => `${l}\n`), `${final}\n`], stderr: [`${KEY}${"e".repeat(4093)}`] });
    assert.match(events[0]!, /^z{997}\[re$/, "the recorded event");
    assert.match(result.stderrTail, /^ed\]e{4093}$/, "the stderr tail");
    assert.ok(result.events.some((e) => /^z{497}\[re$/.test(e.text ?? "")), "the text of the final event");
  });

  test("stderr that is cut inside the key, and masked text that makes it shorter", async () => {
    // 64 KiB of stderr are kept and then the last 4 KiB of the masked text: many keys shrink the first to less than the second.
    const keys = `${LONG_KEY}\n`.repeat(Math.ceil((64 * 1024) / (LONG_KEY.length + 1)) + 1);
    for (const extra of [0, 30, 60]) {
      const { result } = await runOver({ stderr: [keys, "e".repeat(extra)] }, "implement", LONG_KEY);
      assert.match(result.stderrTail, /\[redacted\]/);
      clean(result.stderrTail, "stderrTail", LONG_KEY);
    }
  });

  test("an error of the start that is cut inside the key", async () => {
    const { detail } = (await runOver({ throws: `${"z".repeat(300 - "exec failed (Error): ".length - 3)}${KEY}` })).result;
    assert.match(detail ?? "", /z\[re$/, "masked first, cut after");
    for (const before of [0, 190, 240, 270]) {
      const text = `${"z".repeat(before)}${KEY} end`;
      clean(JSON.stringify((await runOver({ throws: text })).result), `a thrown error, ${before}`);
      clean(JSON.stringify((await runOver({ startError: text.slice(0, 300) })).result), `a start error that came cut, ${before}`);
    }
  });
});

describe("a crash handoff", () => {
  const MAX_NOTE = 8 * 1024;
  const done = (input: Parameters<typeof handoffOf>[0]): Handoff => handoffOf(input, { completed_steps: ["plan#1"], status: "done" });

  test("no part of the key from the events, the journal, the reason or the paths is in it", async () => {
    for (const keep of [20, 60, KEY.length]) {
      const e = await env();
      e.script = (input, n) => {
        if (n > 2) return resultOf({ handoff: done(input) });
        // The first handoff is stored as an older engine did it: with the key in a note that goes to the journal.
        if (n === 1) return resultOf({ handoff: handoffOf(input, { decisions: [{ what: `use ${KEY}`, why: "r" }], dead_ends: [{ tried: `try ${KEY}`, why_failed: "w" }] }) });
        const run = e.store.listOpenRuns()[0]!;
        e.store.appendEvent({ taskId: TASK_ID, runId: run.id, type: AGENT_EVENT, payload: `${KEY}${"y".repeat(MAX_NOTE - keep)}` });
        e.restores = [{ path: `d/${KEY}/AGENTS.md`, action: "removed", reason: "instruction-file" }];
        return resultOf({ exitReason: "context_exceeded", detail: `${"d".repeat(400)}${KEY}` });
      };
      const end = await runTask(e.deps);
      const crash = readAllHandoffs(e.deps.dossier).map((h) => h.handoff).find((h) => h.summary.startsWith("run bị ngắt"));
      assert.ok(crash !== undefined, `${end.status} ${end.reason}: no crash handoff`);
      const notes = crash.notes.join("\n");
      assert.match(notes, /event stream tail:\n[^]*yyyy/);
      assert.match(notes, /journal \(last 20 lines\):\n[^]*\[redacted\]/, "the journal did hold the key");
      clean(JSON.stringify(crash), `the crash handoff (${keep})`);
    }
  });
});
