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
// New values (prints count and hash; paste them by hand): node -e 'const k=Object.keys(JSON.parse(require("fs").readFileSync("engine/test/ratchet/unused-exports.pinned.json"))).sort();console.log(k.length,require("crypto").createHash("sha256").update(k.join("\n")).digest("hex"))'
// A listed export does not move: whoever renames or moves its file wires the export or deletes it in the same change and takes the old line off the list.
const ROOT = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
const PINNED_COUNT = 42;
const PINNED_SHA = "305b298d26d9ea196f353eca3e113c31334a92bc2cc699ff6a77d6139ef1e5c6";
const NON_PRODUCTION_COUNT = 46;
const NON_PRODUCTION_SHA = "427b0bcdd75f7b532e4149e27b6118646026d1be1dfbf9943e2f0e28b1a53e9a";
const FILE = "engine/test/ratchet/unused-exports.pinned.json";
const PINNED = JSON.parse(readFileSync(join(ROOT, FILE), "utf8")) as Record<string, string>;

function scan(base: string): string[] {
  const { project, close } = openProject(base, join(base, "tsconfig.json"));
  try { return unusedExports(project, base); } finally { close(); }
}

const git = (...args: string[]): string => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 20 });
const ok = (...args: string[]): boolean => { try { git(...args); return true; } catch { return false; } };

/** What origin/main says: its pinned keys, "not-yet" when the file is not on main (the first PR), or "unreadable" when main cannot be read at all (a shallow checkout). Any other git error throws. */
function keysOnMain(): string[] | "not-yet" | "unreadable" {
  if (!ok("cat-file", "-e", "origin/main")) return "unreadable";
  if (!ok("cat-file", "-e", `origin/main:${FILE}`)) return "not-yet";
  return Object.keys(JSON.parse(git("show", `origin/main:${FILE}`)) as Record<string, string>);
}

const MOVE_RULE = "A listed export does not move. Whoever renames or moves its file wires the export or deletes it in the same change, and takes the old line off the list (then lower PINNED_COUNT and update PINNED_SHA); an entry is never carried over to the new path.";

/** The stale pinned keys, each with what to do; a key whose name now sits under another path is named as a move. */
function staleMessage(found: string[], pinned: Record<string, string>): string {
  const stale = Object.keys(pinned).filter((k) => !found.includes(k));
  if (stale.length === 0) return "";
  const name = (k: string) => k.slice(k.indexOf("#") + 1);
  const moved = stale.filter((k) => found.some((f) => !Object.hasOwn(pinned, f) && name(f) === name(k)));
  const head = moved.length > 0 ? `${moved.join(", ")}: the file was renamed or moved. ${MOVE_RULE} ` : "";
  return `${head}${stale.join(", ")}: this now has a production user, or is gone: delete its line from ${FILE}, then lower PINNED_COUNT and update PINNED_SHA`;
}

test("a renamed file that holds a listed export is told what to do", () => {
  const pinned = { "engine/src/a/old.ts#f": "#1 wire it" };
  const msg = staleMessage(["engine/src/a/new.ts#f"], pinned);
  assert.match(msg, /file was renamed or moved/);
  assert.match(msg, /does not move/);
  assert.match(msg, /takes the old line off the list/);
  assert.match(staleMessage([], pinned), /now has a production user, or is gone/);
  assert.doesNotMatch(staleMessage([], pinned), /renamed or moved/);
  assert.equal(staleMessage(["engine/src/a/old.ts#f"], pinned), "");
});

test("every exported declaration of production code has a production user, or is pinned with a reason and a number; the list only shrinks (L171)", (t) => {
  const found = scan(ROOT);
  assert.ok(found.length > 20, "the scan reads the production files");
  assert.deepEqual(found.filter((k) => !Object.hasOwn(PINNED, k)), [], "no production code names this: wire it in the same PR, with a test through the real entry. Never add it to the pinned list.");
  const stale = staleMessage(found, PINNED);
  assert.ok(stale === "", stale);
  assert.deepEqual(Object.entries(PINNED).filter(([, why]) => !/#\d+/.test(why)).map(([k]) => k), [], "every pinned entry names the open issue or PR that will give it a user");
  const keys = Object.keys(PINNED).sort();
  assert.equal(keys.length, PINNED_COUNT, "the count of pinned entries changed: an addition is not allowed, a removal lowers PINNED_COUNT");
  assert.equal(createHash("sha256").update(keys.join("\n")).digest("hex"), PINNED_SHA, "the pinned set changed: update PINNED_SHA only for a removal");
  const main = keysOnMain();
  if (main === "unreadable") {
    assert.equal(process.env["CI"], undefined, "CI is set and origin/main cannot be read: the checkout of the job test needs fetch-depth: 0 (#191)");
    t.diagnostic("origin/main cannot be read here, so the comparison with main is not made (CI makes it)");
  } else if (main === "not-yet") t.diagnostic("the pinned file is not on origin/main yet: PINNED_COUNT and PINNED_SHA are the base");
  else assert.deepEqual(keys.filter((k) => !main.includes(k)), [], "an entry that origin/main does not have is an addition");
});

const IMPORT = /(?:from|import\()\s*["'](\.[^"']+)["']/g;

test("the non-production set is exact: every path exists, and no production file imports one of them (L171)", () => {
  const stale = [...NON_PRODUCTION].filter((p) => !existsSync(join(ROOT, p)));
  assert.deepEqual(stale, [], "a path of NON_PRODUCTION does not exist: delete it");
  const tracked = execFileSync("git", ["-C", ROOT, "ls-files", "engine/src"], { encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".ts") && isProduction(f));
  assert.ok(tracked.length > 100, "the check reads the production files");
  const sorted = [...NON_PRODUCTION].sort();
  assert.equal(sorted.length, NON_PRODUCTION_COUNT, "the count of NON_PRODUCTION changed: a path added there hides its functions from the scan; say why in the PR and update the pins");
  assert.equal(createHash("sha256").update(sorted.join("\n")).digest("hex"), NON_PRODUCTION_SHA, "NON_PRODUCTION changed: update NON_PRODUCTION_SHA together with the count");
  const everything = execFileSync("git", ["-C", ROOT, "ls-files", "engine/src", "engine/test"], { encoding: "utf8" }).split("\n").filter((f) => /\.(ts|mjs)$/.test(f) && !f.startsWith("engine/test/ratchet/unused-exports"));
  const texts = new Map(everything.map((f) => [f, readFileSync(join(ROOT, f), "utf8")]));
  const unnamed = sorted.filter((p) => ![...texts].some(([f, text]) => f !== p && text.includes(p.slice(p.lastIndexOf("/") + 1))));
  assert.deepEqual(unnamed, [], "nothing imports or starts this file: it is dead, delete it and its line in NON_PRODUCTION");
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
