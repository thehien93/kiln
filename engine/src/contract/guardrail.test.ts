import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ContractError, findWritableGuardrailConflicts, loadProject } from "./index.ts";

const conflicts = (writable: string[], globs: string[]) => findWritableGuardrailConflicts(writable, globs).length > 0;

test("a glob that names a file inside a writable directory conflicts", () => {
  assert.ok(conflicts(["scripts/"], ["scripts/verify"]));
  assert.ok(conflicts(["scripts"], ["scripts/verify"]));
  assert.ok(conflicts(["./coverage/"], ["coverage/jest.config.js"]));
  assert.ok(conflicts(["test-results/"], ["**/*.config.*"]));
  assert.ok(conflicts(["src/"], ["src/**/auth/**"]));
  assert.ok(conflicts(["node_modules/.cache/"], ["node_modules/.cache/eslint.config.js"]));
});

test("a writable path inside, or equal to, a guarded path conflicts", () => {
  assert.ok(conflicts([".github/workflows/"], [".github/**"]));
  assert.ok(conflicts([".github/"], [".github/**"]));
  assert.ok(conflicts(["scripts/verify"], ["scripts/verify"]));
  assert.ok(conflicts(["tools/lint/cache/"], ["tools/lint"]));
  assert.ok(conflicts(["Makefile"], ["Makefile"]));
});

test("the repo root as a writable path conflicts with every glob", () => {
  for (const root of [".", "./", ""]) assert.ok(conflicts([root], ["scripts/verify"]), root);
});

test("disjoint paths do not conflict", () => {
  assert.ok(!conflicts(["coverage/", "test-results/", ".next/", "node_modules/.cache/"], ["scripts/verify", ".github/**", "Makefile", "tsconfig*.json", "jest.config.*"]));
  // `**` can reach into any writable directory, so a glob like this one always overlaps
  assert.ok(conflicts(["coverage/"], ["**/auth/**"]));
  assert.ok(!conflicts(["scripts/tmp/"], ["scripts/verify"]));
  assert.ok(!conflicts(["scriptsx/"], ["scripts/**"]));
  assert.ok(!conflicts(["src/"], ["srcs/**"]));
});

test("glob features: *, ?, classes, braces, ** in the middle", () => {
  assert.ok(conflicts(["cfg/"], ["cfg/app.{yml,yaml}"]));
  assert.ok(!conflicts(["cfg/"], ["other/app.{yml,yaml}"]));
  assert.ok(conflicts(["a/b/c/"], ["a/**/c/x.txt"]));
  assert.ok(conflicts(["a/"], ["a/**/c/x.txt"]));
  assert.ok(!conflicts(["z/"], ["a/**/c/x.txt"]));
  assert.ok(conflicts(["dir/"], ["dir/file?.js"]));
  assert.ok(conflicts(["dir/"], ["dir/[ab].js"]));
  assert.ok(conflicts(["tsconfig.base.json"], ["tsconfig*.json"]));
  assert.ok(!conflicts(["tsconfig.yml"], ["tsconfig*.json"]));
});

test("slash-less globs are anchored at the repo root", () => {
  assert.ok(!conflicts(["packages/app/"], ["Makefile"]));
  assert.ok(conflicts(["packages/app/"], ["**/Makefile"]));
});

test("issues carry the field path and name both sides", () => {
  const [issue] = findWritableGuardrailConflicts(["coverage/", "scripts/"], ["scripts/verify"]);
  assert.equal(issue?.path, "/workspace/writable_paths/1");
  assert.match(issue?.message ?? "", /scripts\/.*scripts\/verify/);
});

test("invalid writable paths and globs throw ContractError", () => {
  for (const bad of ["/etc", "~/x", "../x", "a/../b", "a\\b"]) {
    assert.throws(() => findWritableGuardrailConflicts([bad], ["x"]), (e) => e instanceof ContractError && e.code === "invalid_path");
  }
  for (const bad of ["", "!x", "a\\b"]) {
    assert.throws(() => findWritableGuardrailConflicts(["x"], [bad]), (e) => e instanceof ContractError && e.code === "invalid_glob");
  }
});

test("loadProject rejects writable_paths that match guardrail globs, and passes without conflicts", () => {
  const spec = readFileSync(new URL("../../../docs/specs/2026-11-30-kiln-design.md", import.meta.url), "utf8");
  const start = spec.indexOf("```yaml\n", spec.indexOf("## 2. Project Contract")) + 8;
  const yaml = spec.slice(start, spec.indexOf("\n```", start));
  loadProject(yaml, { guardrailGlobs: ["scripts/verify", "Makefile", ".github/**", "tsconfig*.json"] });
  assert.throws(
    () => loadProject(yaml, { guardrailGlobs: ["coverage/jest.config.js"] }),
    (e) => e instanceof ContractError && e.code === "writable_path_guardrail" && e.issues[0]?.path === "/workspace/writable_paths/1",
  );
});
