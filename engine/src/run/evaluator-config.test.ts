import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project } from "../contract/index.ts";
import { evaluatorProblems } from "./evaluator-config.ts";

const project = (agents: Record<string, { runtime: string; model: string }>, commands: object = { start: "make start", healthcheck: "make health" }): Project => ({ agents, commands, workspace: { ports: { app: 3000 } } }) as unknown as Project;
const codex = { runtime: "codex", model: "gpt-5.1-codex" };
const sonnet = { runtime: "claude", model: "claude-sonnet-4-5" };
const KEY = { ANTHROPIC_API_KEY: "sk-ant-test-0123456789" };

test("a project without agents.evaluate is refused with the line to add", () => {
  const p = evaluatorProblems(project({ implement: codex }), KEY);
  assert.deepEqual(p.map((x) => x.code), ["evaluator_missing"]);
  assert.match(p[0]!.message, /agents\.evaluate/);
  assert.match(p[0]!.message, /evaluate: \{ runtime: claude, model: <a model other than gpt-5\.1-codex> \}/);
});

test("the same model as the implementer, or as the planner, is refused", () => {
  assert.deepEqual(evaluatorProblems(project({ implement: sonnet, evaluate: sonnet }), KEY).map((x) => x.code), ["evaluator_same_model"]);
  assert.deepEqual(evaluatorProblems(project({ implement: codex, plan: sonnet, evaluate: sonnet }), KEY).map((x) => x.code), ["evaluator_same_model"]);
});

test("a missing or empty key is refused, and the message never holds a key value", () => {
  for (const env of [{}, { ANTHROPIC_API_KEY: "" }]) {
    const p = evaluatorProblems(project({ implement: codex, evaluate: sonnet }), env);
    assert.deepEqual(p.map((x) => x.code), ["evaluator_key_missing"]);
  }
  assert.ok(!evaluatorProblems(project({ implement: sonnet, evaluate: sonnet }), KEY).some((x) => x.message.includes(KEY.ANTHROPIC_API_KEY)));
});

test("an evaluator on another runtime is refused", () => {
  assert.deepEqual(evaluatorProblems(project({ implement: sonnet, evaluate: codex }), KEY).map((x) => x.code), ["evaluator_runtime"]);
});

test("a codex implementer with a claude evaluator and a key has no problem", () => {
  assert.deepEqual(evaluatorProblems(project({ implement: codex, evaluate: sonnet }), KEY), []);
});

test("a project without commands.start or commands.healthcheck is refused: the evaluator grades a running app", () => {
  assert.deepEqual(evaluatorProblems(project({ implement: codex, evaluate: sonnet }, { start: "make start" }), KEY).map((x) => x.code), ["evaluator_app_missing"]);
  assert.deepEqual(evaluatorProblems(project({ implement: codex, evaluate: sonnet }, {}), KEY).map((x) => x.code), ["evaluator_app_missing"]);
});
