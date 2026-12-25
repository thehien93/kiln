import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { openProject, unusedExports } from "./unused-exports.ts";

// Ratchet (L171): an exported function of engine/src that no production code calls is pinned here with the reason. The list may only
// shrink: a function that gets a user must be deleted from unused-exports.pinned.json, and a new function without a user fails the test.
// A guard that nobody calls protects nothing, so its PR also adds a test through the real entry that is red when the call is removed.
const ROOT = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
const PINNED = JSON.parse(readFileSync(new URL("./unused-exports.pinned.json", import.meta.url), "utf8")) as Record<string, string>;

function scan(base: string): string[] {
  const { project, close } = openProject(base, join(base, "tsconfig.json"));
  try { return unusedExports(project, base); } finally { close(); }
}

test("every exported function of production code has a production user, or is pinned with a reason; the list only shrinks (L171)", () => {
  const found = scan(ROOT);
  assert.ok(found.length > 20, "the scan reads the production files");
  assert.deepEqual(found.filter((k) => !Object.hasOwn(PINNED, k)), [], "no production code calls this function: wire it in the same PR, with a test through the real entry. Never add it to the pinned list.");
  assert.deepEqual(Object.keys(PINNED).filter((k) => !found.includes(k)), [], "this function now has a production user, or is gone: delete its line from engine/test/ratchet/unused-exports.pinned.json (the list shrinks with each merge that wires a caller; never edit another line, never add one)");
  assert.deepEqual(Object.entries(PINNED).filter(([, why]) => why.trim().length < 10).map(([k]) => k), [], "every pinned function has a reason");
});

test("the scan counts a call, an import, a shorthand property and a namespace use, and does not count a test, a re-export or a fixture (L171)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-unused-"));
  const put = (name: string, text: string): void => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); };
  const files = {
    "engine/src/a/lib.ts": [
      "export function alone(): number { return 1; }",
      "export function inSameFile(): number { return 2; }",
      "export function viaImport(): number { return 3; }",
      "export const arrowUnused = (): number => 4;",
      "export const arrowShort = (): number => 5;",
      "export function viaNamespace(): number { return 6; }",
      "export function onlyTest(): number { return 7; }",
      "export function onlyReexport(): number { return 8; }",
      "export function onlyFixture(): number { return 9; }",
      "export function sameName(): number { return 10; }",
      "export function callsSame(): number { return inSameFile(); }",
      "export function onlyKit(): number { return 12; }",
      "export const notAFunction = 11;",
    ].join("\n"),
    "engine/src/b/use.ts": 'import { viaImport, arrowShort, callsSame } from "../a/lib.ts";\nimport * as ns from "../a/lib.ts";\nexport const o = { arrowShort };\nexport const v = [viaImport(), ns.viaNamespace(), callsSame()];\nexport function sameName(): number { return 0; }\n',
    "engine/src/b/index.ts": 'export { onlyReexport } from "../a/lib.ts";\n',
    "engine/src/b/use.test.ts": 'import { onlyTest } from "../a/lib.ts";\nonlyTest();\n',
    "engine/src/b/fixtures/f.ts": 'import { onlyFixture } from "../../a/lib.ts";\nexport const x = onlyFixture();\n',
    "engine/src/budget/kit.ts": "export function budgetHelper(): number { return 13; }\n",
    "engine/src/b/y-kit.ts": 'import { onlyKit } from "../a/lib.ts";\nonlyKit();\n',
    "engine/src/b/x-child.ts": 'import { alone } from "../a/lib.ts";\nalone();\n',
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "es2024", module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true, types: [] }, include: ["engine/**/*.ts"] }),
  };
  for (const [name, text] of Object.entries(files)) put(name, text);
  assert.deepEqual(scan(dir), [
    "engine/src/a/lib.ts#alone", "engine/src/a/lib.ts#arrowUnused", "engine/src/a/lib.ts#onlyFixture", "engine/src/a/lib.ts#onlyKit", "engine/src/a/lib.ts#onlyReexport",
    "engine/src/a/lib.ts#onlyTest", "engine/src/a/lib.ts#sameName", "engine/src/b/use.ts#sameName",
  ]);
});
