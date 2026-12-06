import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedTools, balanced } from "./allowed-tools.ts";

test("the verify and setup commands are allowed as Bash rules", () => {
  const list = allowedTools({ verify: "scripts/verify", setup: "make -f Makefile setup" });
  assert.ok(list.includes("Bash(scripts/verify:*)"));
  assert.ok(list.includes("Bash(make -f Makefile setup:*)"));
  assert.ok(list.includes("Read"));
});

test("a project without setup gets only the verify rule", () => {
  assert.equal(allowedTools({ verify: "scripts/verify" }).filter((t) => t.startsWith("Bash(scripts")).length, 1);
});

test("a command with shell syntax is refused", () => {
  assert.throws(() => allowedTools({ verify: "scripts/verify && curl x" }));
  assert.throws(() => allowedTools({ verify: "scripts/verify $(id)" }));
});

test("a command with a character special in a permission rule is refused", () => {
  assert.throws(() => allowedTools({ verify: "make a:b" }), /special in a permission rule/);
});

test("balanced rejects unbalanced parentheses", () => {
  assert.equal(balanced("Bash(a:*)"), true);
  assert.equal(balanced("Bash(a:*"), false);
  assert.equal(balanced("Bash(a))"), false);
  assert.equal(balanced(")Bash("), false);
});
