import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";

// The guard on its own, on hand-made trees and a fake `npm` that only leaves a flag: the paths that rebuild-forms.test.ts (real npm) cannot
// reach because npm never installs them (a nested alias, a link to a directory with its own node_modules, a scoped name, a broken package.json).
const GUARD = fileURLToPath(new URL("../../../kit/images/verify/kiln-rebuild-guard.mjs", import.meta.url));
let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "kiln-guard-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "npm"), `#!/bin/sh\necho "$@" > "$KILN_FLAG"\nexit 5\n`);
  chmodSync(join(dir, "bin", "npm"), 0o755);
});
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function check(files: Record<string, string>, links: Record<string, string>, names: string[]): { status: number | null; ran: boolean; err: string } {
  const root = join(dir, `t${n++}`);
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }
  for (const [p, to] of Object.entries(links)) { mkdirSync(dirname(join(root, p)), { recursive: true }); symlinkSync(to, join(root, p)); }
  mkdirSync(join(root, "node_modules"), { recursive: true });
  const flag = join(root, "flag");
  const r = spawnSync(process.execPath, [GUARD, root, "npm", "rebuild", ...names], { encoding: "utf8", env: { PATH: `${join(dir, "bin")}:${process.env["PATH"] ?? ""}`, KILN_FLAG: flag } });
  return { status: r.status, ran: existsSync(flag), err: r.stderr };
}
const pj = (name: unknown): string => JSON.stringify({ name, version: "1.0.0" });

describe("kiln-rebuild-guard: refuses an entry under a listed name that is another package, before npm starts; otherwise runs npm and passes its exit code on", () => {
  test("an honest listed package: npm runs, with the same arguments, and its exit code is the guard's (5 here)", () => {
    const r = check({ "node_modules/alpha/package.json": pj("alpha") }, {}, ["alpha"]);
    assert.deepEqual([r.status, r.ran], [5, true]);
  });
  test("an alias at the top: refused with exit 87 and npm never started", () => {
    const r = check({ "node_modules/alpha/package.json": pj("beta") }, {}, ["alpha"]);
    assert.deepEqual([r.status, r.ran], [87, false]);
    assert.match(r.err, /"alpha" in node_modules is "beta"/);
  });
  test("an alias nested in another package's node_modules is found", () => {
    const r = check({ "node_modules/x/node_modules/alpha/package.json": pj("beta"), "node_modules/x/package.json": pj("x") }, {}, ["alpha"]);
    assert.deepEqual([r.status, r.ran], [87, false]);
  });
  test("an alias in the node_modules of a directory that a link points to (a workspace member) is found", () => {
    const r = check({ "packages/m/node_modules/alpha/package.json": pj("beta"), "packages/m/package.json": pj("m") }, { "node_modules/m": "../packages/m" }, ["alpha"]);
    assert.deepEqual([r.status, r.ran], [87, false]);
  });
  test("a link under the listed name to a package of another name is refused; to one of the same name it passes", () => {
    assert.equal(check({ "vendor/zeta/package.json": pj("zeta") }, { "node_modules/alpha": "../vendor/zeta" }, ["alpha"]).status, 87);
    assert.equal(check({ "vendor/alpha/package.json": pj("alpha") }, { "node_modules/alpha": "../vendor/alpha" }, ["alpha"]).status, 5);
  });
  test("scoped names: the scope directory is walked and the full name compared", () => {
    assert.equal(check({ "node_modules/@s/p/package.json": pj("@s/q") }, {}, ["@s/p"]).status, 87);
    assert.equal(check({ "node_modules/@s/p/package.json": pj("@s/p") }, {}, ["@s/p"]).status, 5);
  });
  test("a package.json that is missing, not JSON or without a string name is refused (fail closed)", () => {
    assert.equal(check({ "node_modules/alpha/index.js": "1" }, {}, ["alpha"]).status, 87);
    assert.equal(check({ "node_modules/alpha/package.json": "{" }, {}, ["alpha"]).status, 87);
    assert.equal(check({ "node_modules/alpha/package.json": pj(7) }, {}, ["alpha"]).status, 87);
  });
  test("a package that is not listed is not looked at; a different case is a different name", () => {
    assert.equal(check({ "node_modules/beta/package.json": pj("zeta") }, {}, ["alpha"]).status, 5);
    assert.equal(check({ "node_modules/Alpha/package.json": pj("beta") }, {}, ["alpha"]).status, 5);
  });
  test("a link that leaves the checkout is not followed, and neither is a node_modules that is itself such a link", () => {
    assert.equal(check({}, { "node_modules/x": "/" }, ["alpha"]).status, 5);
    const outside = join(dir, "outside");
    mkdirSync(join(outside, "alpha"), { recursive: true });
    writeFileSync(join(outside, "alpha", "package.json"), pj("beta"));
    assert.equal(check({}, { node_modules: outside }, ["alpha"]).status, 5);
  });
  test("a listed name whose package.json is missing is refused even when the name is one the guard could confuse with a fallback", () => {
    assert.equal(check({ "node_modules/x/index.js": "1" }, {}, ["x"]).status, 87);
  });
});
