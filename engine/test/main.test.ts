import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

type Result = { code: number; stdout: string; stderr: string };

function kiln(args: string[]): Promise<Result> {
  return new Promise((resolve) => {
    execFile(process.execPath, [main, ...args], { env: {}, cwd: root }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

test("kiln --help exits 0 and prints usage on stdout", async () => {
  const r = await kiln(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage: kiln/);
  assert.equal(r.stderr, "");
});

test("kiln with no arguments prints usage and exits 0", async () => {
  const r = await kiln([]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage: kiln/);
});

test("an unknown command exits non-zero and reports on stderr", async () => {
  const r = await kiln(["frobnicate"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /unknown command: frobnicate/);
  assert.equal(r.stdout, "");
});

test("an unknown option exits non-zero and reports on stderr", async () => {
  const r = await kiln(["--nope"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /unknown command: --nope/);
});

test("package.json declares only the approved packages", async () => {
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const names = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ].sort();
  assert.deepEqual(names, ["@types/node", "ajv", "typescript", "yaml"]);
});

test("test scripts split fast tests from docker tests", async () => {
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts.test, /!\(\*\.docker\)\.test\.ts/);
  assert.match(pkg.scripts["test:docker"], /\*\.docker\.test\.ts/);
});
