import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ContractError, findWritableGuardrailConflicts, loadProject } from "./index.ts";

const conflicts = (writable: string[], globs: string[]) => findWritableGuardrailConflicts(writable, globs).length > 0;

// Spec 7.3 guardrail list; the lint/test config names are the examples the spec gives (7.3, 2).
const AGENT_INSTRUCTION_GLOBS = ["**/AGENTS*.md", "**/CLAUDE*.md", "**/.claude/**", "**/.codex/**", "**/.agents/**", "**/.mcp.json"];
const SPEC_GUARDRAILS = [
  "scripts/verify", "scripts/setup*", "Makefile", ".github/**", ".kiln/**", "**/.gitattributes",
  ".npmrc", ".pnpmfile.*", "pnpm-workspace.yaml", ".yarnrc*", ".yarn/**",
  ...AGENT_INSTRUCTION_GLOBS,
  "kit/skills/**", "kit/settings/**", "kit/manifest-fields", "spec/**",
  "jest.config.*", ".eslintrc*", "eslint.config.*", "tsconfig*.json", "playwright.config.*", "packages/eslint-config/**",
];

const specYaml = (): string => {
  const spec = readFileSync(new URL("../../../docs/specs/2026-11-30-kiln-design.md", import.meta.url), "utf8");
  const start = spec.indexOf("```yaml\n", spec.indexOf("## 2. Project Contract")) + 8;
  return spec.slice(start, spec.indexOf("\n```", start));
};

test("the spec 2 example loads with the full spec 7.3 guardrail list", () => {
  const p = loadProject(specYaml(), { guardrailGlobs: SPEC_GUARDRAILS });
  assert.deepEqual(p.workspace?.writable_paths, ["test-results/", "coverage/", ".next/", "node_modules/.cache/", "node_modules/.prisma/"]);
});

test("guardrail files that may appear inside a writable directory are left to spec 7.4 steps 3, 4, 6", () => {
  for (const glob of AGENT_INSTRUCTION_GLOBS) assert.ok(!conflicts(["test-results/", "coverage/"], [glob]), glob);
  assert.ok(!conflicts(["coverage/"], ["**/.gitattributes"]));
  assert.ok(!conflicts(["coverage/"], ["**/auth/**"]));
  assert.ok(!conflicts(["node_modules/.cache/"], ["tsconfig*.json", "**/eslint.config.*"]));
});

test("case 1: the glob matches P itself or an ancestor of P", () => {
  assert.ok(conflicts([".github/workflows/"], [".github/**"]));
  assert.ok(conflicts([".github/"], [".github/**"]));
  assert.ok(conflicts([".claude/"], ["**/.claude/**"]));
  assert.ok(conflicts([".kiln/skills/x/"], [".kiln/**"]));
  assert.ok(conflicts(["scripts/verify"], ["scripts/verify"]));
  assert.ok(conflicts(["Makefile"], ["Makefile"]));
  assert.ok(conflicts(["tsconfig.base.json"], ["tsconfig*.json"]));
  assert.ok(conflicts(["tools/lint/cache/"], ["tools/lint"]));
  assert.ok(conflicts(["a/b/AGENTS.md"], ["**/AGENTS*.md"]));
});

test("case 2: the glob marks P as a directory (`X/**` guards X)", () => {
  assert.ok(conflicts(["packages/x/.claude/"], ["**/.claude/**"]));
  assert.ok(conflicts(["packages/x/.claude"], ["**/.claude/**"]));
  assert.ok(conflicts(["deep/er/.codex/"], ["**/.codex/**"]));
  assert.ok(conflicts([".yarn/"], [".yarn/**"]));
});

test("case 3: the glob's literal prefix lies inside or equals P", () => {
  assert.ok(conflicts(["packages/"], ["packages/eslint-config/**"]));
  assert.ok(conflicts(["packages/eslint-config/"], ["packages/eslint-config/**"]));
  assert.ok(conflicts(["scripts/"], ["scripts/verify"]));
  assert.ok(conflicts(["scripts"], ["scripts/verify"]));
  assert.ok(conflicts(["scripts/"], ["scripts/setup*"]));
  assert.ok(conflicts(["./coverage/"], ["coverage/jest.config.js"]));
  assert.ok(conflicts(["packages/"], ["packages/*/eslint.config.js"]));
  assert.ok(conflicts(["cfg/"], ["cfg/app.{yml,yaml}"]));
});

test("a glob starting with ** has no literal prefix, so only cases 1 and 2 apply", () => {
  assert.ok(!conflicts(["packages/"], ["**/Makefile"]));
  assert.ok(!conflicts(["src/"], ["**/auth/**"]));
  assert.ok(conflicts(["src/auth/"], ["**/auth/**"]));
});

test("the repo root as a writable path conflicts with every glob", () => {
  for (const root of [".", "./", ""]) {
    assert.ok(conflicts([root], ["scripts/verify"]), root);
    assert.ok(conflicts([root], ["**/AGENTS*.md"]), root);
  }
});

test("near misses do not conflict", () => {
  assert.ok(!conflicts(["scripts/tmp/"], ["scripts/verify"]));
  assert.ok(!conflicts(["scriptsx/"], ["scripts/**"]));
  assert.ok(!conflicts(["scripts/"], ["script/verify"]));
  assert.ok(!conflicts(["src/"], ["srcs/**"]));
  assert.ok(!conflicts(["packages/app/"], ["Makefile"]));
  assert.ok(!conflicts(["packages/app/"], ["packages/eslint-config/**"]));
  assert.ok(!conflicts(["packages/eslint-configs/"], ["packages/eslint-config/**"]));
  assert.ok(!conflicts(["tsconfig.yml"], ["tsconfig*.json"]));
  assert.ok(!conflicts(["cfg/"], ["other/app.{yml,yaml}"]));
  assert.ok(!conflicts(["z/"], ["a/**/c/x.txt"]));
  assert.ok(!conflicts(["coverage/", "test-results/", ".next/"], ["scripts/verify", ".github/**", "Makefile", "tsconfig*.json"]));
  assert.ok(!conflicts([".claudex/"], ["**/.claude/**"]));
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

test("loadProject rejects writable_paths that conflict with guardrail globs", () => {
  assert.throws(
    () => loadProject(specYaml(), { guardrailGlobs: ["coverage/jest.config.js"] }),
    (e) => e instanceof ContractError && e.code === "writable_path_guardrail" && e.issues[0]?.path === "/workspace/writable_paths/1",
  );
  assert.throws(
    () => loadProject(specYaml().replace("[test-results/,", "[.github/workflows/, test-results/,"), { guardrailGlobs: SPEC_GUARDRAILS }),
    (e) => e instanceof ContractError && e.code === "writable_path_guardrail",
  );
});
