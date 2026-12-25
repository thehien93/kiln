import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#175, P10): the loop grades a head only through `verifyGraded` (engine/src/grader/verify.ts), which grades the grader tree and,
// when the head touches the grader, the head too. `verifyHead` and `prepareHead` run ONE commit against the grader files that commit holds, so
// a caller that decides something about a head with them would let the agent grade itself. Only the files below may name them. Every entry has
// the reason why it does not decide about a head; the list only shrinks (a stale entry fails, and the count is pinned). The type
// `GradedVerify` (grader/graded.ts) is the second lock: the loop refuses a verify result that `verifyGraded` did not make.
const ROOT = new URL("../../../", import.meta.url).pathname;

const ALLOWED: Readonly<Record<string, string>> = {
  "engine/src/verify/run.ts": "the module that defines both single-run functions",
  "engine/src/verify/index.ts": "re-exports both for the modules that are listed here",
  "engine/src/grader/verify.ts": "verifyGraded: the one grader of a head; it runs the grader tree and the head",
  "engine/src/evaluate/app.ts": "prepareHead for the evaluator's app: it starts the product at the exact SHA that will be merged (spec 7.4, last sentence of the grading container), it grades nothing; the evaluator starts only on a head whose verifyGraded verdict passed (run/evaluator-port.ts verifyOf)",
  "engine/src/recovery/verify-runner.ts": "setup classification (spec 4.4): runs the install command only, on base and on the head, to tell who broke the install; it never produces a pass",
  "engine/src/verify/test-docker.ts": "test helper of the single-run tests",
  "engine/src/verify/run.test.ts": "unit test of the single run",
  "engine/src/verify/mount-budget.test.ts": "unit test of the single run",
  "engine/src/verify/listing-budget.test.ts": "unit test of the single run",
};
const PINNED_COUNT = 9;

const WORD = (name: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_$])${name}(?![\\p{L}\\p{N}_$])`, "u");
const decode = (t: string): string => t.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g, (m, a?: string, b?: string, c?: string) => { const cp = parseInt((a ?? b ?? c) as string, 16); return cp > 0x10ffff ? m : String.fromCodePoint(cp); });

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mts|cts|mjs|cjs|js)$/.test(e.name) ? [p] : [];
  });
}
const SELF = "engine/test/ratchet/graded-verify.test.ts";
const ALL = [...sources("engine/src"), ...sources("engine/test")].filter((f) => f !== SELF);
const text = (f: string): string => decode(readFileSync(join(ROOT, f), "utf8"));

/** Names the functions (as an import, an alias, a re-export, a member or a string key) or reaches the verify module as a whole. */
export function reachesSingleRun(raw: string): boolean {
  const t = decode(raw);
  if (WORD("verifyHead").test(t) || WORD("prepareHead").test(t)) return true;
  const mod = String.raw`["'\x60][^"'\x60]*verify/(?:index|run)\.ts["'\x60]`;
  return new RegExp(String.raw`import\s*\*\s*as\s+[\p{L}\p{N}_$]+\s+from\s*${mod}`, "u").test(t)
    || new RegExp(String.raw`export\s*\*\s*(?:as\s+[\p{L}\p{N}_$]+\s+)?from\s*${mod}`, "u").test(t)
    || new RegExp(String.raw`import\s*\(\s*${mod}`, "u").test(t);
}

test("only the listed files may name verifyHead or prepareHead, or take the verify module whole", () => {
  const strangers = ALL.filter((f) => ALLOWED[f] === undefined && reachesSingleRun(text(f)));
  assert.deepEqual(strangers, [], "grade through verifyGraded (engine/src/grader); do not add a file to the list");
});

test("every listed file still needs its entry, has a reason, and the list does not grow", () => {
  const stale = Object.keys(ALLOWED).filter((f) => !ALL.includes(f) || !reachesSingleRun(text(f)));
  assert.deepEqual(stale, [], "remove the entry of a file that no longer names them");
  for (const [f, why] of Object.entries(ALLOWED)) assert.ok(why.length > 20, `${f} needs a reason`);
  assert.equal(Object.keys(ALLOWED).length, PINNED_COUNT, "the list only shrinks: lower PINNED_COUNT when you remove an entry");
});

test("the scan sees aliases, re-exports, namespace imports, dynamic imports and escapes", () => {
  for (const src of [
    `import { verifyHead as v } from "../verify/index.ts";`,
    `export { verifyHead } from "../verify/run.ts";`,
    `import * as V from "../verify/index.ts"; V.verifyHead(x)`,
    `export * from "../verify/run.ts";`,
    `const m = await import("../verify/index.ts");`,
    `const f = x.prepare\\u0048ead;`,
    `const f = x.verify\\x48ead;`,
    `import * as V from "../verify/index.ts"; V["verify" + "Head"](x)`,
    `import { prepareHead as p } from "../verify/index.ts";`,
  ]) assert.equal(reachesSingleRun(src), true, src);
  for (const src of [`import { verifyGraded } from "../grader/index.ts";`, `verifyHeadSetupRunner(x)`, `import { cleanupVerify } from "../verify/index.ts";`]) assert.equal(reachesSingleRun(src), false, src);
});

test("verifyGradedWith, which takes a fake run, is named only by verify.ts and by tests", () => {
  const offenders = ALL.filter((f) => f !== "engine/src/grader/verify.ts" && !/\.test\.ts$/.test(f) && WORD("verifyGradedWith").test(text(f)));
  assert.deepEqual(offenders, [], "a production file that can pass its own run would make a GradedVerify for a fake grade");
  assert.ok(!readFileSync(join(ROOT, "engine/src/grader/index.ts"), "utf8").includes("verifyGradedWith"), "index.ts does not export it");
});

test("only the grader makes a GradedVerify, and only tests import the test support", () => {
  const MAKERS = new Set(["engine/src/grader/graded.ts", "engine/src/grader/verify.ts", "engine/src/grader/test-support.ts"]);
  assert.deepEqual(ALL.filter((f) => !MAKERS.has(f) && WORD("markGraded").test(text(f))), [], "only verifyGraded makes the result the loop accepts");
  const testOnly = ALL.filter((f) => /gradedForTest|grader\/test-support\.ts/.test(text(f)) && f !== "engine/src/grader/test-support.ts");
  const offenders = testOnly.filter((f) => !/\.test\.ts$/.test(f) && f !== "engine/src/run/test-kit.ts");
  assert.deepEqual(offenders, []);
  void relative;
});
