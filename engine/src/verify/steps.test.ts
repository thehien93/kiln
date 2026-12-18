import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { VerifyInputError } from "./errors.ts";
import { PACKAGE_MANAGERS, guardMounts, rebuildArgv } from "./steps.ts";

describe("rebuildArgv: the allowlist becomes arguments, so each entry must be a plain package name", () => {
  test("package names, scoped or not, are passed through after `rebuild`", () => {
    assert.deepEqual(rebuildArgv("pnpm", ["esbuild", "@prisma/engines", "sharp.js"]), ["pnpm", "rebuild", "esbuild", "@prisma/engines", "sharp.js"]);
    assert.deepEqual(rebuildArgv("npm", []), ["npm", "rebuild"]);
  });
  const bad = ["--config.x=y", "-r", "a b", "../x", "a/b", "@scope", "@/x", "UPPER", "", "a;b", "$(x)", "a\nb", "x".repeat(215), ".hidden", "a\\b"];
  for (const name of bad) test(`refuses ${JSON.stringify(name.slice(0, 20))}`, () => assert.throws(() => rebuildArgv("pnpm", [name]), VerifyInputError));
  test("only the package managers that have a rebuild command are accepted", () => {
    assert.deepEqual([...PACKAGE_MANAGERS], ["pnpm", "npm"]);
    for (const m of ["yarn", "sh", "pnpm ", "", "/usr/bin/pnpm"]) assert.throws(() => rebuildArgv(m, ["a"]), VerifyInputError, m);
  });
});

test("guardMounts: one read-only mount per guardrail file, from the grader volume, over the same path in the checkout", () => {
  const m = guardMounts({ checkout: "c", evidence: "e", grader: "g", writable: [], guarded: ["scripts/verify", ".kiln/lib/a.mjs"] });
  assert.deepEqual(m, [
    { type: "volume", source: "g", target: "/checkout/scripts/verify", subpath: "scripts/verify", readonly: true },
    { type: "volume", source: "g", target: "/checkout/.kiln/lib/a.mjs", subpath: ".kiln/lib/a.mjs", readonly: true },
  ]);
});
