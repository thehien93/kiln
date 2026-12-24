import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { marker, startRegistry } from "./test-registry.ts";
import type { Registry } from "./test-registry.ts";

// What the rebuild allowlist binds, probed with the real pnpm and the real npm on a registry on 127.0.0.1 (spec 7.4 step 1). The list is by NAME
// (REBUILD_IS_BY_NAME): each test says which package's script runs when the head changes the source of the listed name `alpha`, and the
// last test is the guardrail: the script of a package that is NOT listed (`beta`, `zeta`) never runs, in any of these forms.
// The engine's commands are modelled: install with the scripts and the pnpmfile off, then `pnpm rebuild alpha` (dangerously-allow-all-builds)
// or the guard that wraps `npm rebuild alpha` (kit/images/verify/kiln-rebuild-guard.mjs, run on the host with the checkout as its path).
const GUARD = fileURLToPath(new URL("../../../kit/images/verify/kiln-rebuild-guard.mjs", import.meta.url));
const REFUSED = "refused";
type Manager = "pnpm" | "npm";
interface Form {
  name: string;
  files: Record<string, unknown>;
  /** Labels of the scripts that ran (the real package name and where it came from), sorted; or REFUSED when the guard stopped the rebuild. */
  want: Partial<Record<Manager, string[] | typeof REFUSED>>;
}

const pkg = (name: string, label: string, version = "9.0.0"): unknown => ({ name, version, scripts: marker(label) });
const root = (dependencies: Record<string, string>, extra: Record<string, unknown> = {}): unknown => ({ name: "root", version: "1.0.0", private: true, dependencies, ...extra });
const WS = "packages:\n  - packages/*\n";

const FORMS: Form[] = [
  { name: "control: the listed name at its version", files: { "package.json": root({ alpha: "1.0.0", beta: "1.0.0" }) }, want: { pnpm: ["alpha@1"], npm: ["alpha@1"] } },
  { name: "a changed version of the listed package: its script runs", files: { "package.json": root({ alpha: "2.0.0", beta: "1.0.0" }) }, want: { pnpm: ["alpha@2"], npm: ["alpha@2"] } },
  { name: "the same name nested at another version: both run", files: { "package.json": root({ alpha: "1.0.0", gamma: "1.0.0" }) }, want: { pnpm: ["alpha@1", "alpha@2"], npm: ["alpha@1", "alpha@2"] } },
  { name: "a file: source with the listed name: its script runs", files: { "package.json": root({ alpha: "file:./vendor/alpha" }), "vendor/alpha/package.json": pkg("alpha", "alpha@file") }, want: { pnpm: ["alpha@file"], npm: ["alpha@file"] } },
  { name: "npm: alias of ANOTHER package under the listed name: pnpm runs nothing, npm is refused", files: { "package.json": root({ alpha: "npm:beta@1.0.0" }) }, want: { pnpm: [], npm: REFUSED } },
  { name: "file: source of another package under the listed name: pnpm runs nothing, npm is refused", files: { "package.json": root({ alpha: "file:./vendor/zeta" }), "vendor/zeta/package.json": pkg("zeta", "zeta@file") }, want: { pnpm: [], npm: REFUSED } },
  { name: "the listed package under another name (npm: alias): pnpm runs it (it selects by the real name), npm does not", files: { "package.json": root({ beta: "npm:alpha@1.0.0" }) }, want: { pnpm: ["alpha@1"], npm: [] } },
  { name: "a file: package named in another case: nothing runs", files: { "package.json": root({ Alpha: "file:./vendor/Alpha" }), "vendor/Alpha/package.json": pkg("Alpha", "Alpha@file") }, want: { pnpm: [], npm: [] } },
  { name: "a file: package that is not listed: nothing runs", files: { "package.json": root({ zeta: "file:./vendor/zeta" }), "vendor/zeta/package.json": pkg("zeta", "zeta@file") }, want: { pnpm: [], npm: [] } },
  { name: "a pnpm workspace package with the listed name (workspace file from base): pnpm runs nothing, npm ignores the file", files: { "package.json": root({ beta: "1.0.0" }), "pnpm-workspace.yaml": WS, "packages/alpha/package.json": pkg("alpha", "alpha@ws") }, want: { pnpm: [], npm: [] } },
  { name: "an npm workspace package with the listed name: npm runs its script, pnpm ignores the field; an unlisted workspace package never runs", files: { "package.json": root({ beta: "1.0.0" }, { workspaces: ["packages/*"] }), "packages/alpha/package.json": pkg("alpha", "alpha@npmws"), "packages/zeta/package.json": pkg("zeta", "zeta@npmws") }, want: { pnpm: [], npm: ["alpha@npmws"] } },
  { name: "an alias of another package under the listed name, brought in by another dependency and hoisted: pnpm runs nothing, npm is refused", files: { "package.json": root({ delta: "1.0.0" }) }, want: { pnpm: [], npm: REFUSED } },
  { name: "an alias of another package under the listed name inside an npm workspace member: npm does not rebuild the member's node_modules", files: { "package.json": root({ alpha: "1.0.0" }, { workspaces: ["packages/*"] }), "packages/m/package.json": { name: "m", version: "1.0.0", dependencies: { alpha: "npm:beta@1.0.0" } } }, want: { pnpm: ["alpha@1"], npm: ["alpha@1"] } },
];

let registry: Registry;
const dirs: string[] = [];
before(async () => {
  registry = await startRegistry([
    { name: "alpha", version: "1.0.0", scripts: marker("alpha@1") }, { name: "alpha", version: "2.0.0", scripts: marker("alpha@2") },
    { name: "beta", version: "1.0.0", scripts: marker("beta@1") }, { name: "gamma", version: "1.0.0", dependencies: { alpha: "2.0.0" } }, { name: "delta", version: "1.0.0", dependencies: { alpha: "npm:beta@1.0.0" } },
  ]);
});
after(async () => { await registry.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// Async on purpose: the registry runs in this process, and a blocking spawn would starve it.
function run(cwd: string, env: Record<string, string>, cmd: string, args: string[]): Promise<{ status: number | null; out: string }> {
  return new Promise((ok) => {
    const c = spawn(cmd, args, { cwd, env: { PATH: process.env["PATH"] ?? "", ...env } });
    let out = "";
    c.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    c.stderr.on("data", (d: Buffer) => { out += d.toString(); });
    c.on("close", (status) => ok({ status, out }));
  });
}

async function grade(form: Form, manager: Manager): Promise<string[] | typeof REFUSED> {
  const dir = mkdtempSync(join(tmpdir(), "kiln-forms-"));
  dirs.push(dir);
  const proj = join(dir, "p");
  for (const [path, content] of Object.entries(form.files)) {
    mkdirSync(dirname(join(proj, path)), { recursive: true });
    writeFileSync(join(proj, path), typeof content === "string" ? content : JSON.stringify(content));
  }
  const log = join(dir, "ran.txt");
  const env = { HOME: dir, CI: "true", KILN_PROBE_LOG: log, npm_config_registry: `${registry.url}/`, npm_config_cache: join(dir, "cache"), npm_config_store_dir: join(dir, "store"), npm_config_update_notifier: "false" };
  const ok = async (r: ReturnType<typeof run>, what: string): Promise<void> => { const x = await r; assert.equal(x.status, 0, `${what}: ${x.out.slice(-600)}`); };
  const ran = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split(";").filter((l) => l !== "").sort() : []);
  if (manager === "pnpm") {
    await ok(run(proj, env, "pnpm", ["install", "--lockfile-only", "--ignore-scripts"]), "lockfile");
    await ok(run(proj, { ...env, npm_config_ignore_scripts: "true", npm_config_ignore_pnpmfile: "true" }, "pnpm", ["install", "--frozen-lockfile"]), "install");
    assert.deepEqual(ran(), [], "the install runs no script");
    await ok(run(proj, { ...env, npm_config_ignore_pnpmfile: "true", npm_config_dangerously_allow_all_builds: "true" }, "pnpm", ["rebuild", "alpha"]), "rebuild");
    return ran();
  }
  await ok(run(proj, env, "npm", ["install", "--package-lock-only", "--ignore-scripts"]), "lockfile");
  await ok(run(proj, { ...env, npm_config_ignore_scripts: "true" }, "npm", ["ci"]), "install");
  assert.deepEqual(ran(), [], "the install runs no script");
  const r = await run(proj, env, process.execPath, [GUARD, proj, "npm", "rebuild", "alpha"]);
  if (r.status === 87) return REFUSED;
  assert.equal(r.status, 0, r.out.slice(-600));
  return ran();
}

describe("what the rebuild allowlist runs, per form, with the real pnpm and npm (the list is by name)", { concurrency: 4, timeout: 8 * 60_000 }, () => {
  const results = new Map<string, string[] | typeof REFUSED>();
  for (const form of FORMS) {
    for (const manager of ["pnpm", "npm"] as const) {
      const want = form.want[manager];
      if (want === undefined) continue;
      test(`${manager}: ${form.name}: ${want === REFUSED ? "refused" : want.length === 0 ? "no script runs" : `runs ${want.join(", ")}`}`, async () => {
        const got = await grade(form, manager);
        results.set(`${manager}|${form.name}`, got);
        assert.deepEqual(got, want);
      });
    }
  }
  after(() => {
    assert.equal(results.size, FORMS.length * 2, "every form was run with both managers");
    // The guardrail: a script that ran belongs to a package that is listed (alpha), never to beta or zeta, in any form and with either manager.
    for (const [key, got] of results) if (got !== REFUSED) assert.ok(got.every((l) => l.startsWith("alpha@")), `${key}: an unlisted package ran: ${got.join(", ")}`);
  });
});
