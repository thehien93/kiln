import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { VerifyInputError } from "./errors.ts";
import type { MainResult } from "./docker-run.ts";
import { PACKAGE_MANAGERS, guardMounts, interpretPrepare, rebuildArgv } from "./steps.ts";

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

describe("interpretPrepare: what the helper's end means for a tree that the head made (finding: exits 3 and 4 had no test)", () => {
  const r = (over: Partial<MainResult>): MainResult => ({ exitCode: 0, timedOut: false, oomKilled: false, logTail: "tail", ...over });
  test("exit 0 is ready", () => assert.equal(interpretPrepare(r({}), "a writable path"), undefined));
  test("exit 3 (a tree that cannot be emptied), a timeout and an out-of-memory kill are each a fail of the head, with their own reason", () => {
    assert.match(interpretPrepare(r({ exitCode: 3, logTail: "cannot empty: EACCES\n" }), "a writable path")!, /holds a tree that cannot be emptied: cannot empty: EACCES/);
    assert.match(interpretPrepare(r({ exitCode: null, timedOut: true }), "a dependency path")!, /within the time limit/);
    assert.match(interpretPrepare(r({ exitCode: 137, oomKilled: true }), "a dependency path")!, /within the memory limit/);
  });
  test("exit 4 (a host I/O error), a crash and a kill from outside are infrastructure: thrown, never a verdict", () => {
    assert.throws(() => interpretPrepare(r({ exitCode: 4, logTail: "EIO" }), "a writable path"), /host I\/O error/);
    assert.throws(() => interpretPrepare(r({ exitCode: 1 }), "a writable path"), /failed \(exit 1\)/);
    assert.throws(() => interpretPrepare(r({ exitCode: 137 }), "a writable path"), /failed \(exit 137\)/);
  });
});
