import assert from "node:assert/strict";
import { test } from "node:test";
import { createClaudeParser } from "./claude-events.ts";
import { createCodexParser } from "./codex-events.ts";
import { classifyErrorText } from "./parsed.ts";
import { createClaudeRunner, createCodexRunner } from "./runner.ts";
import { fakeExec, fixture, makeInput, scratch } from "./test-kit.ts";
import type { AgentRunner, ExitReason } from "./types.ts";

const C = (m: string) => `claude-2.1.336-${m}.jsonl`;
const X = (m: string) => `codex-0.173.0-${m}.jsonl`;
const claude = () => createClaudeRunner({ exec: fakeExec(), killGraceMs: 60 });
const codex = () => createCodexRunner({ exec: fakeExec(), sandbox: "danger-full-access", budget: { kind: "unenforced" }, killGraceMs: 60 });

async function reason(runner: AgentRunner, name: string): Promise<{ r: ExitReason; detail?: string; retries: number }> {
  const s = scratch();
  try {
    const out = await runner.run(makeInput(s.dir, { FAKE_EVENTS: fixture(name), FAKE_EXIT: "1" }));
    return { r: out.exitReason, detail: out.detail, retries: out.retryEvents };
  } finally {
    s.cleanup();
  }
}

test("Claude 2.1.336 captures: each failure maps to the reason the caller's retry rule needs", async () => {
  const expected: Record<string, ExitReason> = {
    "401": "cli_start_failed", // authentication: environment
    "404": "config_error", // unknown model or no access
    ctx: "context_exceeded", // 400 with terminal_reason prompt_too_long
    err400: "api_error", // a plain 400 stays an API error
    "429": "rate_limited",
    "529": "api_error",
    budget: "budget_exceeded",
    badso: "output_invalid",
  };
  for (const [name, want] of Object.entries(expected)) assert.equal((await reason(claude(), C(name))).r, want, name);
});

test("Codex 0.173.0 captures: each failure maps to the reason the caller's retry rule needs", async () => {
  const expected: Record<string, ExitReason> = { "401": "cli_start_failed", "404": "config_error", ctx: "context_exceeded", "429": "rate_limited" };
  for (const [name, want] of Object.entries(expected)) assert.equal((await reason(codex(), X(name))).r, want, name);
});

test("the Codex context-window error is not a retry although it says 'before retrying'", async () => {
  const r = await reason(codex(), X("ctx"));
  assert.equal(r.retries, 0);
  assert.equal(r.r, "context_exceeded");
  const real = await reason(codex(), X("429"));
  assert.equal(real.retries, 1, "'Reconnecting... 1/1 (...)' is a retry");
});

test("structured Claude fields beat the text: a 401 in the text decides nothing, the status does", () => {
  const parse = (o: Record<string, unknown>) => createClaudeParser().parse({ type: "result", subtype: "success", is_error: true, ...o }).final?.outcome;
  assert.equal(parse({ result: "request 401 failed at line 401", api_error_status: 400, api_error_type: "invalid_request_error" }), "api_error");
  assert.equal(parse({ result: "boom", api_error_status: 404 }), "config_error");
  assert.equal(parse({ result: "boom", api_error_type: "not_found_error" }), "config_error");
  assert.equal(parse({ result: "boom", terminal_reason: "prompt_too_long", api_error_status: 400 }), "context_exceeded");
  assert.equal(parse({ result: "Invalid API key", api_error_status: 401 }), "auth");
  assert.equal(parse({ result: "no structured fields, status 429 here" }), "api_error", "a bare number in text is not a signal");
  assert.equal(parse({ result: "Too Many Requests" }), "rate_limited", "a message shape is a fallback signal");
});

test("text fallback matches message shapes and never bare numbers", () => {
  assert.equal(classifyErrorText("unexpected status 401 Unauthorized: Incorrect API key provided"), "auth");
  assert.equal(classifyErrorText("exceeded retry limit, last status: 429 Too Many Requests"), "rate_limited");
  assert.equal(classifyErrorText("The model nope does not exist"), "config_error");
  assert.equal(
    classifyErrorText("Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."),
    "context_exceeded",
  );
  for (const text of ["error 401", "HTTP 429", "port 404", "exit 400", "line 401 of 429"]) assert.equal(classifyErrorText(text), "api_error", text);
});

test("Codex retry detection needs the real 'Reconnecting... n/m' shape", () => {
  const kind = (message: string) => createCodexParser().parse({ type: "error", message }).kind;
  assert.equal(kind("Reconnecting... 2/5 (stream disconnected)"), "retry");
  assert.equal(kind("Start a new thread or clear earlier history before retrying."), "other");
  assert.equal(kind("retrying soon"), "other");
});
