import assert from "node:assert/strict";
import { test } from "node:test";
import { ContractError, loadHandoff, loadProject, loadTask } from "./index.ts";

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ContractError, `expected ContractError, got ${String(err)}`);
    return err.code;
  }
  return "no error";
}

test("YAML aliases and anchors are rejected, including a billion-laughs payload", () => {
  assert.equal(codeOf(() => loadTask("a: &x [1]\nb: *x\n")), "yaml_alias");
  assert.equal(codeOf(() => loadTask("a: &x 1\n")), "yaml_alias");
  let bomb = "l0: &l0 [x, x, x, x, x, x, x, x, x]\n";
  for (let i = 1; i < 9; i++) bomb += `l${i}: &l${i} [${Array(9).fill(`*l${i - 1}`).join(", ")}]\n`;
  assert.equal(codeOf(() => loadTask(bomb)), "yaml_alias");
});

test("duplicate keys are rejected in YAML and in JSON", () => {
  assert.equal(codeOf(() => loadTask("title: a\ntitle: b\n")), "duplicate_key");
  assert.equal(codeOf(() => loadHandoff('{"summary": "a", "summary": "b"}')), "duplicate_key");
  assert.equal(codeOf(() => loadTask("a:\n  k: 1\n  k: 2\n")), "duplicate_key");
});

test("excessive nesting is rejected without a raw RangeError", () => {
  assert.equal(codeOf(() => loadTask("a: " + "[".repeat(100) + "]".repeat(100))), "yaml_too_deep");
  assert.equal(codeOf(() => loadHandoff('{"a":'.repeat(40) + "1" + "}".repeat(40))), "yaml_too_deep");
  assert.equal(codeOf(() => loadHandoff('{"a":'.repeat(40_000) + "1" + "}".repeat(40_000))), "yaml_too_deep");
  assert.equal(codeOf(() => loadTask("a: " + "[".repeat(200_000))), "yaml_too_deep");
  let block = "";
  for (let i = 0; i < 100; i++) block += `${" ".repeat(i)}k${i}:\n`;
  assert.equal(codeOf(() => loadTask(block)), "yaml_too_deep");
});

test("unsafe YAML features are rejected: custom tags, merge keys, odd keys, multiple documents", () => {
  assert.equal(codeOf(() => loadTask("a: !!python/object:os.system x\n")), "yaml_unsafe");
  assert.equal(codeOf(() => loadTask("? [a, b]\n: 1\n")), "yaml_unsafe");
  assert.equal(codeOf(() => loadTask("1: a\n")), "yaml_unsafe");
  assert.equal(codeOf(() => loadTask('"__proto__": {x: 1}\n')), "yaml_unsafe");
  assert.equal(codeOf(() => loadTask("a: 1\n---\nb: 2\n")), "parse_error");
});

test("a __proto__ key does not pollute Object.prototype", () => {
  codeOf(() => loadProject('"__proto__": {polluted: true}\n'));
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
});

test("limits are enforced at the byte level for multi-byte text", () => {
  const text = "é".repeat(100); // 200 bytes
  assert.equal(codeOf(() => loadTask(text, { maxBytes: 150 })), "too_large");
  assert.equal(codeOf(() => loadTask(new TextEncoder().encode(text), { maxBytes: 150 })), "too_large");
});
