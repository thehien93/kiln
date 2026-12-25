import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#177, lesson O): which contract is in force is decided by ONE function, `currentContract` (run/contract-current.ts): the event
// `contract.version` plus both files of the version. `readPlan`, `contractVersion` and `contractFiles` pick a version by the files alone, so
// a reader that uses them gets another version than the others after a kill during a re-plan. Only the dossier module (which owns the files)
// and that one function may name them. Test files are not scanned.
const ROOT = new URL("../../../", import.meta.url).pathname;
const ALLOWED_PREFIX = ["engine/src/dossier/"];
const ALLOWED_FILES = ["engine/src/run/contract-current.ts"];
const NAME = /(?<![\p{L}\p{N}_$])(readPlan|contractVersion|contractFiles)(?![\p{L}\p{N}_$])/u;
// A raw read of a contract file by its name: a string that is exactly the name of a file of a version (a comment or a longer text does not match).
const FILE = /(["'])(?:contract|plan)(?:\.v[\w${}.]*)?\.(?:md|json)\1|(["'`])(?:contract|plan)\.v\$\{/u;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Files that name one of the three and are not allowed to. The planted test runs it on any text. */
export function pickers(list: readonly string[], text: (rel: string) => string): string[] {
  return list.filter((rel) => !ALLOWED_PREFIX.some((p) => rel.startsWith(p)) && !ALLOWED_FILES.includes(rel)).filter((rel) => NAME.test(text(rel)) || (rel.startsWith("engine/src/") && FILE.test(text(rel))));
}

const files = ["engine/src", "engine/test"].flatMap((d) => sources(join(ROOT, d))).map((p) => relative(ROOT, p));

test("no reader picks a contract version by the files: they all use currentContract", () => {
  assert.deepEqual(pickers(files, (rel) => readFileSync(join(ROOT, rel), "utf8")), [], "use currentContract / mustContract / contractNumber (run/contract-current.ts)");
});

test("the function itself still uses all three (the list may only shrink)", () => {
  assert.match(readFileSync(join(ROOT, ALLOWED_FILES[0]!), "utf8"), /readPlan[\s\S]*contractVersion|contractVersion[\s\S]*readPlan/);
});

test("a planted picker is found, a lookalike and the dossier are not", () => {
  const planted: Record<string, string> = {
    "engine/src/run/brief.ts": "contractFiles(Math.max(1, contractVersion(dossier)))",
    "engine/src/pr/body.ts": "const plan = readPlan(dossier);",
    "engine/src/dossier/dossier.ts": "export function readPlan(d) {}",
    "engine/src/run/raw.ts": 'readFileSync(join(root, "contract.md"))',
    "engine/src/run/raw2.ts": "readFileSync(join(root, `plan.v${n}.json`))",
    "engine/src/run/lookalike.ts": "const myreadPlan = 1; readPlans(); contractVersions; // contract.md --plan <plan.json>",
  };
  assert.deepEqual(pickers(Object.keys(planted), (rel) => planted[rel]!), ["engine/src/run/brief.ts", "engine/src/pr/body.ts", "engine/src/run/raw.ts", "engine/src/run/raw2.ts"]);
});
