import assert from "node:assert/strict";
import { test } from "node:test";
import { EvaluateFailure } from "./errors.ts";
import { assertEvaluatorDiffers, modelKey } from "./models.ts";

const claude = (model: string) => ({ runtime: "claude", model });
const codex = (model: string) => ({ runtime: "codex", model });

function code(evaluator: { runtime: string; model: string }, impl: { runtime: string; model: string }[]): string | undefined {
  try {
    assertEvaluatorDiffers(evaluator, impl);
    return undefined;
  } catch (e) {
    assert.ok(e instanceof EvaluateFailure, String(e));
    return e.code;
  }
}

test("a different model, or a different runtime, passes", () => {
  assert.equal(code(claude("claude-opus-4-1"), [claude("claude-sonnet-4-5")]), undefined);
  assert.equal(code(claude("claude-sonnet-5-5"), [claude("claude-sonnet-4-5")]), undefined);
  assert.equal(code(claude("opus"), [claude("claude-sonnet-4-5"), claude("haiku")]), undefined);
  assert.equal(code(codex("gpt-5.1-codex"), [claude("claude-sonnet-4-5")]), undefined);
  assert.equal(code(codex("gpt-5.1-codex"), [codex("gpt-5-codex")]), undefined);
});

test("the same model gives evaluator_same_as_implementer, whatever the spelling", () => {
  const same = "evaluator_same_as_implementer";
  assert.equal(code(claude("claude-sonnet-4-5"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude(" Claude-Sonnet-4-5 "), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude("claude-sonnet-4-5-20250929"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude("claude-sonnet-4-5-latest"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude("claude-sonnet-4-5[1m]"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude("anthropic/claude-sonnet-4-5"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude("us.anthropic.claude-sonnet-4-5-20250929-v1:0"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude("claude-sonnet-4-5@20250929"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(codex("GPT-5.1-Codex"), [codex("gpt-5.1-codex")]), same);
});

// B1 (review of #108): every documented spelling of one model is the same model. Sources: Models overview and
// "Model IDs and versioning" on platform.claude.com (alias without date, dated snapshot, Bedrock and Vertex forms).
// Not confirmed in the docs reachable here: the `-0` alias (claude-sonnet-4-0) and `-latest`; they are handled because
// the CLI and older docs use them. The OpenAI form `gpt-5-2025-08-07` is not in the docs tools available (Claude docs
// and context7 only); it is the snapshot form of the OpenAI API and is handled the same way.
test("B1: alias, snapshot and platform spellings of one model are the same model", () => {
  const same = "evaluator_same_as_implementer";
  const groups: string[][] = [
    ["claude-sonnet-4-0", "claude-sonnet-4-20250514", "claude-sonnet-4", "anthropic.claude-sonnet-4-20250514-v1:0", "claude-sonnet-4@20250514", "us.anthropic.claude-sonnet-4-20250514-v1:0"],
    ["claude-opus-4-0", "claude-opus-4-20250514", "claude-opus-4"],
    ["claude-opus-4-1", "claude-opus-4-1-20250805", "anthropic.claude-opus-4-1-20250805-v1:0", "claude-opus-4-1@20250805"],
    ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929", "global.anthropic.claude-sonnet-4-5-20250929-v1:0"],
    ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-haiku-4-5@20251001", "anthropic.claude-haiku-4-5"],
    ["claude-3-7-sonnet-latest", "claude-3-7-sonnet-20250219", "claude-3-7-sonnet"],
    ["claude-3-5-haiku-latest", "claude-3-5-haiku-20241022"],
    ["claude-sonnet-4-6", "anthropic.claude-sonnet-4-6", "claude-sonnet-4-6[1m]"],
    ["claude-opus-4-6", "anthropic.claude-opus-4-6-v1"],
    ["claude-opus-5", "anthropic.claude-opus-5", "claude-opus-5-0"],
    ["claude-opus-5-5", "global.anthropic.claude-opus-5-5", "anthropic.claude-opus-5-5"],
    ["claude-fable-5-2", "global.anthropic.claude-fable-5-2"],
    ["claude-sonnet-4-5", "claude-sonnet-4-5-fast", "claude-sonnet-4-5-20250929-thinking"],
  ];
  for (const g of groups) for (const a of g) for (const b of g) assert.equal(code(claude(a), [claude(b)]), same, `${a} vs ${b}`);
  const cg: string[][] = [["gpt-5", "gpt-5-2025-08-07", "GPT-5", "gpt-5-latest", "gpt-5.0", "gpt-5-mini", "gpt-5-codex", "openai/gpt-5-2025-08-07"], ["gpt-5.1", "gpt-5.1-codex", "gpt-5.1-codex-max", "gpt-5.1-2025-11-13"], ["o3", "o3-2025-04-16", "o3-mini"], ["o4-mini", "o4-mini-2025-04-16"]];
  for (const g of cg) for (const a of g) for (const b of g) assert.equal(code(codex(a), [codex(b)]), same, `${a} vs ${b}`);
});

test("B1: different versions or families stay different, and an unknown suffix does not hide a version", () => {
  const pairs: Array<[string, string]> = [
    ["claude-sonnet-4-5", "claude-sonnet-4-6"], ["claude-sonnet-4", "claude-sonnet-4-5"], ["claude-opus-4-0", "claude-opus-4-1"], ["claude-sonnet-4-5", "claude-opus-4-5"],
    ["claude-opus-5", "claude-opus-5-5"], ["claude-3-7-sonnet", "claude-sonnet-4"], ["claude-sonnet-4-5-fast", "claude-sonnet-4-6"], ["claude-fable-5-2", "claude-opus-5-5"],
  ];
  for (const [a, b] of pairs) assert.equal(code(claude(a), [claude(b)]), undefined, `${a} vs ${b}`);
  for (const [a, b] of [["gpt-5", "gpt-5.1"], ["gpt-5", "o3"], ["gpt-4o", "gpt-5"], ["o3", "o4-mini"]] as const) assert.equal(code(codex(a), [codex(b)]), undefined, `${a} vs ${b}`);
});

test("an alias may be any model of its family: it is the same as every id of that family", () => {
  const same = "evaluator_same_as_implementer";
  assert.equal(code(claude("sonnet"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude("claude-sonnet-5-5"), [claude("sonnet")]), same);
  assert.equal(code(claude("sonnet"), [claude("sonnet")]), same);
  assert.equal(code(claude("opusplan"), [claude("claude-opus-4-1")]), same);
  assert.equal(code(claude("opusplan"), [claude("claude-sonnet-4-5")]), same);
  assert.equal(code(claude("opusplan"), [claude("haiku")]), undefined);
  assert.equal(code(claude("opus"), [claude("sonnet")]), undefined);
});

test("every implement run is compared, not only the first", () => {
  assert.equal(code(claude("claude-opus-4-1"), [claude("claude-sonnet-4-5"), claude("claude-opus-4-1")]), "evaluator_same_as_implementer");
});

test("a name it cannot read fails closed with evaluator_model_unknown, on either side", () => {
  const unknown = "evaluator_model_unknown";
  for (const bad of ["default", "best", "", "claude", "claude-sonnet", "claude-sonnet-4.5", "claude-sonnet-opus-4", "claude-sonnet-4_x", "sonnet 4", "my-finetune"]) {
    assert.equal(code(claude(bad), [claude("claude-opus-4-1")]), unknown, `evaluator ${bad}`);
    assert.equal(code(claude("claude-opus-4-1"), [claude(bad)]), unknown, `implementer ${bad}`);
  }
  assert.equal(code({ runtime: "gemini", model: "x" }, [claude("claude-opus-4-1")]), unknown);
  assert.equal(code(codex("llama"), [claude("claude-opus-4-1")]), unknown);
  assert.equal(code(claude("claude-opus-4-1"), []), unknown, "no implement run given");
});

test("modelKey: ids keep the version, aliases keep the family", () => {
  assert.deepEqual(modelKey(claude("claude-3-5-haiku")), { kind: "id", runtime: "claude", family: "haiku", id: "haiku-3.5" });
  assert.deepEqual(modelKey(claude("sonnet")), { kind: "alias", runtime: "claude", families: ["sonnet"] });
});
