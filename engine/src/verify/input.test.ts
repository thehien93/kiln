import assert from "node:assert/strict";
import { test } from "node:test";
import { VerifyInputError } from "./errors.ts";
import { assertDependencyOutsideWritable, assertVerifyId, commandArgv, normalizeWritablePaths } from "./input.ts";

test("commands become argument arrays; anything a shell would interpret is refused", () => {
  assert.deepEqual(commandArgv("scripts/verify", "verify"), ["scripts/verify"]);
  assert.deepEqual(commandArgv("  make -f Makefile setup-install ", "setup"), ["make", "-f", "Makefile", "setup-install"]);
  for (const bad of ["", "   ", "a; b", "a | b", "a && b", "echo $HOME", "echo `id`", "a > b", "sh -c 'x'", 'a "b"', "a\\b", "rm *", "a\nb", "$(x)"]) {
    assert.throws(() => commandArgv(bad, "verify"), VerifyInputError, JSON.stringify(bad));
  }
});

test("writable paths: relative directories, trailing slash removed, no escapes, no overlap", () => {
  assert.deepEqual(normalizeWritablePaths(["test-results/", "coverage", ".next/", "node_modules/.cache/", "node_modules/.prisma"]),
    ["test-results", "coverage", ".next", "node_modules/.cache", "node_modules/.prisma"]);
  for (const bad of ["", "/", "/abs", "../x", "a/../b", ".", "./a", ".git", "a/.GIT/b", "a,b", 'a"b', "a\nb", "a/b a;c"]) {
    assert.throws(() => normalizeWritablePaths([bad]), VerifyInputError, JSON.stringify(bad));
  }
  assert.throws(() => normalizeWritablePaths(["a", "a/"]), /overlap/);
  assert.throws(() => normalizeWritablePaths(["a/b", "a"]), /overlap/);
  assert.deepEqual(normalizeWritablePaths(["a-b", "a"]), ["a-b", "a"]);
});

test("verify ids become part of resource names and must be plain", () => {
  assert.equal(assertVerifyId("0c623949f238"), "0c623949f238");
  for (const bad of ["", "ab", "UPPER12345", "a b c d e", "x/../y", "-abcd", "a".repeat(60)]) assert.throws(() => assertVerifyId(bad), VerifyInputError, bad);
});

test("a dependency path may hold a writable path, never the other way round", () => {
  assert.doesNotThrow(() => assertDependencyOutsideWritable(["node_modules"], ["node_modules/.cache", "test-results"]));
  assert.doesNotThrow(() => assertDependencyOutsideWritable(["node_modules"], ["node_modules2"]));
  assert.throws(() => assertDependencyOutsideWritable(["build/node_modules"], ["build"]), /inside writable path "build"/);
  assert.throws(() => assertDependencyOutsideWritable(["node_modules"], ["node_modules"]), VerifyInputError);
});
