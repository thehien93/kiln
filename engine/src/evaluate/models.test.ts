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
  for (const bad of ["default", "best", "", "claude", "claude-sonnet", "claude-sonnet-4.5", "claude-sonnet-opus-4", "claude-sonnet-4-x", "sonnet 4", "my-finetune"]) {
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
