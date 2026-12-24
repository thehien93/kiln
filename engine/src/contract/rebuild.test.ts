import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { VerifyInputError } from "../verify/errors.ts";
import { REBUILD_IS_BY_NAME, rebuildArgv } from "../verify/steps.ts";
import { ContractError } from "./errors.ts";
import { loadProject } from "./load.ts";
import { MAX_PACKAGE_NAME_BYTES, MAX_REBUILD_PACKAGES, PACKAGE_MANAGERS, rebuildProblem } from "./rebuild.ts";
import { readSchema } from "./validate.ts";

const TEMPLATE = readFileSync(new URL("../../../kit/templates/.kiln/project.yaml", import.meta.url), "utf8");
const BASE = TEMPLATE.replace(/^ {2}rebuild:.*$/m, "").replace("id: replace-me", "id: demo");

function load(rebuild: string): unknown {
  return loadProject(BASE.replace("  dependency_paths: [node_modules]", `  dependency_paths: [node_modules]\n  rebuild: ${rebuild}`));
}
const yamlOf = (manager: string, packages: readonly string[]): string => `{ manager: ${JSON.stringify(manager)}, packages: ${JSON.stringify(packages)} }`;

const name = (n: number): string => "a".repeat(n);
// Multibyte: 107 characters of 2 bytes are 214 bytes, the longest allowed in bytes, but not ASCII.
const TWO_BYTE = "é".repeat(107);
const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${i}`);

type Case = { why: string; manager: string; packages: string[] };
const OK: Case[] = [
  { why: "none", manager: "pnpm", packages: [] },
  { why: "npm, none", manager: "npm", packages: [] },
  { why: "plain, scoped, dotted, tilde and dashed names", manager: "pnpm", packages: ["esbuild", "@prisma/engines", "sharp.js", "a~b", "x-y_z", "0abc", "@a-b.c/d_e~f", "@0/1"] },
  { why: "a name of exactly 214 bytes", manager: "pnpm", packages: [name(214)] },
  { why: "exactly 50 packages", manager: "npm", packages: many(MAX_REBUILD_PACKAGES) },
];
const REFUSED: Case[] = [
  { why: "a name of 215 bytes", manager: "pnpm", packages: [name(215)] },
  { why: "a scoped name of 215 bytes", manager: "pnpm", packages: [`@s/${name(212)}`] },
  { why: "a name of 214 bytes in 107 multibyte characters", manager: "pnpm", packages: [TWO_BYTE] },
  { why: "51 packages", manager: "pnpm", packages: many(MAX_REBUILD_PACKAGES + 1) },
  { why: "a duplicate", manager: "pnpm", packages: ["esbuild", "esbuild"] },
  { why: "yarn", manager: "yarn", packages: ["a"] },
  { why: "a shell", manager: "sh", packages: [] },
  { why: "a manager with a trailing blank", manager: "pnpm ", packages: [] },
  { why: "a manager as a path", manager: "/usr/bin/pnpm", packages: [] },
  { why: "an empty manager", manager: "", packages: [] },
  { why: "an uppercase manager", manager: "PNPM", packages: [] },
  ...["--config.x=y", "-r", "a b", "../x", "a/b", "@scope", "@/x", "@s/", "UPPER", "", "a;b", "$(x)", "a\nb", "a\n", ".hidden", "a\\b", "a@1.0.0", "a*", "a>b", "a\u0000b", "é", "_x", "-x", "~x", "@_s/x", "@s/_x", "@s/-x", "@s/.x", "@S/x", "@s/X", "Abc", "aB", "abC", "@sC/x", "@s/aB", "a/b/c", "@a/b/c", "@@a/b", "@s/é"]
    .map((n): Case => ({ why: `the name ${JSON.stringify(n)}`, manager: "pnpm", packages: [n] })),
];

describe("one list of cases through both users of the rule: the project loader and rebuildArgv (L50)", () => {
  for (const c of OK) {
    test(`accepted by both: ${c.why}`, () => {
      assert.doesNotThrow(() => load(yamlOf(c.manager, c.packages)));
      assert.deepEqual(rebuildArgv(c.manager, c.packages), [c.manager, "rebuild", ...c.packages]);
      assert.equal(rebuildProblem(c.manager, c.packages), undefined);
    });
  }
  for (const c of REFUSED) {
    test(`refused by both: ${c.why}`, () => {
      assert.throws(() => load(yamlOf(c.manager, c.packages)), ContractError);
      assert.throws(() => rebuildArgv(c.manager, c.packages), VerifyInputError);
      assert.notEqual(rebuildProblem(c.manager, c.packages), undefined);
    });
  }
  test("the cases cover each boundary on both sides (a limit moved by one turns a case red)", () => {
    assert.equal(MAX_PACKAGE_NAME_BYTES, 214);
    assert.equal(MAX_REBUILD_PACKAGES, 50);
    assert.deepEqual([...PACKAGE_MANAGERS], ["pnpm", "npm"]);
    assert.equal(Buffer.byteLength(TWO_BYTE), MAX_PACKAGE_NAME_BYTES);
    assert.ok(TWO_BYTE.length < MAX_PACKAGE_NAME_BYTES);
  });
  test("the worst accepted allowlist is a short command line (the count and the length bound its bytes)", () => {
    const worst = rebuildArgv("pnpm", Array.from({ length: MAX_REBUILD_PACKAGES }, (_, i) => `${String(i).padStart(2, "0")}${name(MAX_PACKAGE_NAME_BYTES - 2)}`));
    assert.ok(worst.slice(2).every((n) => Buffer.byteLength(n) === MAX_PACKAGE_NAME_BYTES));
    assert.equal(worst.length, 2 + MAX_REBUILD_PACKAGES);
    assert.ok(Buffer.byteLength(worst.join(" ")) <= "pnpm rebuild".length + MAX_REBUILD_PACKAGES * (MAX_PACKAGE_NAME_BYTES + 1));
    assert.ok(MAX_REBUILD_PACKAGES * (MAX_PACKAGE_NAME_BYTES + 1) < 16 * 1024);
  });
});

describe("workspace.rebuild in the loader", () => {
  test("it is optional: a project without it loads and builds nothing", () => {
    const p = loadProject(BASE);
    assert.equal(p.workspace?.rebuild, undefined);
  });
  test("a valid field is read into the type", () => {
    const p = load(yamlOf("pnpm", ["esbuild"])) as ReturnType<typeof loadProject>;
    assert.deepEqual(p.workspace?.rebuild, { manager: "pnpm", packages: ["esbuild"] });
  });
  test("both keys are required and nothing else is accepted", () => {
    for (const bad of ["{ manager: pnpm }", "{ packages: [a] }", "{ manager: pnpm, packages: [a], flags: [x] }", "{ manager: pnpm, packages: a }", "{ manager: pnpm, packages: [1] }", "[]", "pnpm"]) {
      assert.throws(() => load(bad), ContractError, bad);
    }
  });
  test("the template carries the field, empty, and says what it allows", () => {
    assert.match(TEMPLATE, /^ {2}rebuild: \{ manager: pnpm, packages: \[\] \}$/m);
    assert.deepEqual(loadProject(TEMPLATE.replace("id: replace-me", "id: demo")).workspace?.rebuild, { manager: "pnpm", packages: [] });
    assert.match(TEMPLATE, /network access\s+# through the slot's egress allowlist/);
    assert.match(TEMPLATE, /binaries\.prisma\.sh:443/);
  });
  test("the schema description says what the field allows, and names the Prisma host", () => {
    const text = JSON.stringify(readSchema("project"));
    assert.match(text, /build scripts of these packages run with network access through the slot's egress allowlist/);
    assert.match(text, /Prisma needs binaries\.prisma\.sh:443/);
  });
  test("the limit of a list of names (L113) is one text: the exported constant, the schema description and the template comment say the same", () => {
    assert.match(REBUILD_IS_BY_NAME, /names packages only/);
    assert.match(REBUILD_IS_BY_NAME, /change the version or the source of a listed package/);
    assert.match(REBUILD_IS_BY_NAME, /under a listed name/);
    const rebuild = (readSchema("project") as { properties: { workspace: { properties: { rebuild: { description: string } } } } }).properties.workspace.properties.rebuild;
    assert.ok(rebuild.description.includes(REBUILD_IS_BY_NAME), "schema description");
    assert.ok(TEMPLATE.replace(/\n\s*#\s*/g, " ").includes(REBUILD_IS_BY_NAME), "template comment");
  });
});
