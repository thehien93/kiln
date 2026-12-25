import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import { NON_PRODUCTION, isProduction, openProject, unusedExports } from "./unused-exports.ts";

// Ratchet (L171): an exported function, class or object member of engine/src that no production code names is pinned in
// unused-exports.pinned.json with its reason. The list may only shrink, and three places hold it: the file, PINNED_COUNT and PINNED_SHA
// below (so an addition changes two reviewed places besides the file), and the same file on origin/main when it exists there.
// A guard that nobody calls protects nothing, so its PR adds a test through the real entry that is red when the call is removed.
// To shrink: wire the function (or delete it), delete its line from the json, and lower PINNED_COUNT and update PINNED_SHA
// (`node -e` over the sorted keys joined by a newline, sha256; the failure message prints the value).
const ROOT = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
const PINNED_COUNT = 42;
const PINNED_SHA = "305b298d26d9ea196f353eca3e113c31334a92bc2cc699ff6a77d6139ef1e5c6";
const FILE = "engine/test/ratchet/unused-exports.pinned.json";
const PINNED = JSON.parse(readFileSync(join(ROOT, FILE), "utf8")) as Record<string, string>;

function scan(base: string): string[] {
  const { project, close } = openProject(base, join(base, "tsconfig.json"));
  try { return unusedExports(project, base); } finally { close(); }
}

/** The pinned keys on origin/main, or undefined when that file is not on main yet (the first PR) or git has no origin/main (a shallow checkout). */
function keysOnMain(): string[] | undefined {
  try {
    const out = execFileSync("git", ["-C", ROOT, "show", `origin/main:${FILE}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 20 });
    return Object.keys(JSON.parse(out) as Record<string, string>);
  } catch {
    return undefined;
  }
}

test("every exported declaration of production code has a production user, or is pinned with a reason and a number; the list only shrinks (L171)", () => {
  const found = scan(ROOT);
  assert.ok(found.length > 20, "the scan reads the production files");
  assert.deepEqual(found.filter((k) => !Object.hasOwn(PINNED, k)), [], "no production code names this: wire it in the same PR, with a test through the real entry. Never add it to the pinned list.");
  assert.deepEqual(Object.keys(PINNED).filter((k) => !found.includes(k)), [], "this now has a production user, or is gone: delete its line from engine/test/ratchet/unused-exports.pinned.json, then lower PINNED_COUNT and update PINNED_SHA");
  assert.deepEqual(Object.entries(PINNED).filter(([, why]) => !/#\d+/.test(why)).map(([k]) => k), [], "every pinned entry names the open issue or PR that will give it a user");
  const keys = Object.keys(PINNED).sort();
  assert.equal(keys.length, PINNED_COUNT, "the count of pinned entries changed: an addition is not allowed, a removal lowers PINNED_COUNT");
  assert.equal(createHash("sha256").update(keys.join("\n")).digest("hex"), PINNED_SHA, "the pinned set changed: update PINNED_SHA only for a removal");
  const main = keysOnMain();
  if (main !== undefined) assert.deepEqual(keys.filter((k) => !main.includes(k)), [], "an entry that origin/main does not have is an addition");
});

const IMPORT = /(?:from|import\()\s*["'](\.[^"']+)["']/g;

test("the non-production set is exact: every path exists, and no production file imports one of them (L171)", () => {
  const stale = [...NON_PRODUCTION].filter((p) => !existsSync(join(ROOT, p)));
  assert.deepEqual(stale, [], "a path of NON_PRODUCTION does not exist: delete it");
  const tracked = execFileSync("git", ["-C", ROOT, "ls-files", "engine/src"], { encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".ts") && isProduction(f));
  assert.ok(tracked.length > 100, "the check reads the production files");
  const bad = tracked.flatMap((f) => [...readFileSync(join(ROOT, f), "utf8").matchAll(IMPORT)]
    .map((m) => normalize(join(dirname(f), m[1] as string))).filter((t) => NON_PRODUCTION.has(t)).map((t) => `${f} imports ${t}`));
  assert.deepEqual(bad, [], "production code imports a file that the scan treats as test code: it is production, take it out of NON_PRODUCTION");
});

test("the scan counts a call, an alias, a dynamic import, a class, an object member and a namespace use, and not recursion, a test, a re-export or a helper (L171)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-unused-"));
  const put = (name: string, text: string): void => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); };
  const lib = [
    "alone", "inSameFile", "viaImport", "viaNamespace", "onlyTest", "onlyReexport", "onlyFixture", "sameName", "onlyKit", "onlyChild", "aliased", "dynamicly",
  ].map((n) => `export function ${n}(): number { return 1; }`);
  const files: Record<string, string> = {
    "engine/src/a/lib.ts": [
      ...lib,
      "export const arrowUnused = (): number => 4;",
      "export const arrowShort = (): number => 5;",
      "export function callsSame(): number { return inSameFile(); }",
      "export function recur(n: number): number { return n <= 0 ? 0 : recur(n - 1); }",
      "export class UnusedClass {}",
      "export class UsedClass {}",
      "export const handlers = { used(): number { return 1; }, unusedMember(): number { return 2; }, arrow: (): number => 3 };",
      "export const wholeObj = { a(): number { return 1; } };",
      "export const notAFunction = 11;",
    ].join("\n"),
    "engine/src/b/use.ts": [
      'import { viaImport, arrowShort, callsSame, UsedClass, handlers, aliased as other, wholeObj } from "../a/lib.ts";',
      'import * as ns from "../a/lib.ts";',
      "export const o = { arrowShort };",
      "export const v = [viaImport(), ns.viaNamespace(), callsSame(), other(), new UsedClass(), handlers.used(), handlers.arrow(), wholeObj];",
      'export async function lazy(): Promise<number> { const { dynamicly } = await import("../a/lib.ts"); return dynamicly(); }',
      "export function sameName(): number { return 0; }",
    ].join("\n"),
    "engine/src/b/index.ts": 'export { onlyReexport } from "../a/lib.ts";\n',
    "engine/src/b/use.test.ts": 'import { onlyTest } from "../a/lib.ts";\nonlyTest();\n',
    "engine/src/b/fixtures/f.ts": 'import { onlyFixture } from "../../a/lib.ts";\nexport const x = onlyFixture();\n',
    "engine/src/run/finalize-kit.ts": 'import { onlyKit } from "../a/lib.ts";\nonlyKit();\n',
    "engine/src/scheduler/claim-child.ts": 'import { onlyChild, alone } from "../a/lib.ts";\nonlyChild();\nalone();\n',
    "engine/src/budget/kit.ts": "export function budgetHelper(): number { return 13; }\n",
    "engine/src/c/latest-guard.ts": "export function latestGuardFn(): number { return 1; }\n",
    "engine/src/c/grandchild.ts": "export function grandFn(): number { return 1; }\n",
    "engine/src/c/skill-kit.ts": "export function skillFn(): number { return 1; }\n",
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "es2024", module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true, types: [] }, include: ["engine/**/*.ts"] }),
  };
  for (const [name, text] of Object.entries(files)) put(name, text);
  const expected = [
    "alone", "arrowUnused", "onlyChild", "onlyFixture", "onlyKit", "onlyReexport", "onlyTest", "recur", "sameName", "UnusedClass", "handlers.unusedMember",
  ].map((n) => `engine/src/a/lib.ts#${n}`).concat(["engine/src/b/use.ts#sameName", "engine/src/b/use.ts#lazy", "engine/src/c/latest-guard.ts#latestGuardFn", "engine/src/c/grandchild.ts#grandFn", "engine/src/c/skill-kit.ts#skillFn"]);
  assert.deepEqual(scan(dir), expected.sort());
});
