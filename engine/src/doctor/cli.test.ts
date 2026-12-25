import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../cli/commands.ts";
import { cleanRoutes, REPO, TOKEN, wf } from "./test-fixtures.ts";
import type { Routes } from "./test-fixtures.ts";

function fakeFetch(routes: Routes): typeof fetch {
  return async (url) => {
    const path = String(url).replace("https://api.github.com", "");
    const r = routes[path];
    const res = r === undefined ? { status: 404, body: { message: "Not Found" } } : typeof r === "function" ? r() : r;
    return new Response(res.body === undefined ? "" : JSON.stringify(res.body), { status: res.status });
  };
}

async function run(args: string[], env: Record<string, string>, routes: Routes, cwd: string) {
  let out = "";
  let err = "";
  const code = await runCli(args, { stdout: (s) => (out += s), stderr: (s) => (err += s) }, { env, cwd, clock: () => new Date(), fetch: fakeFetch(routes) });
  return { code, out, err };
}

async function installed(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-cli-"));
  const r = await run(["install", dir, "--id", "app", "--remote", `github.com/${REPO}`], {}, {}, dir);
  assert.ok(r.out.includes("created"), r.out);
  await mkdir(join(dir, ".github/workflows"), { recursive: true });
  return dir;
}

test("install on a fresh repo copies the kit and reports what is still missing (no token, no ci/test job)", async () => {
  const dir = await installed();
  const r = await run(["install", dir], {}, {}, dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /0 created, \d+ kept/);
  assert.match(r.err, /error placeholder_left/);
  assert.match(r.err, /error check_no_workflow/);
  assert.match(r.out, /warn token_missing/);
});

test("doctor with a token, a clean workflow and a clean GitHub: ok, exit 0, token never printed", async () => {
  const dir = await installed();
  const file = join(dir, ".kiln/project.yaml");
  const text = await readFile(file, "utf8");
  await writeFile(file, text.replace("REPLACE-WITH-CODEX-MODEL-ID", "gpt-5.1-codex").replace("REPLACE-WITH-CLAUDE-MODEL-ID", "claude-sonnet-4-5"));
  const routes = cleanRoutes({ "ci.yml": wf("  push:\n  pull_request:") });
  const r = await run(["doctor", dir, "--token-env", "MY_TOKEN"], { MY_TOKEN: TOKEN, ANTHROPIC_API_KEY: "k-0123456789" }, routes, dir);
  assert.equal(r.err, "");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /kiln doctor: ok/);
  assert.equal((r.out + r.err).includes(TOKEN), false);
});

test("doctor with a PAT in the variable exits 1 and says so", async () => {
  const dir = await installed();
  const pat = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  const r = await run(["doctor", dir, "--token-env", "MY_TOKEN"], { MY_TOKEN: pat }, cleanRoutes(), dir);
  assert.equal(r.code, 1);
  assert.match(r.err, /token_not_installation/);
  assert.equal((r.out + r.err).includes(pat), false);
});

test("doctor without --token-env, or with an unset variable, is an error; a bad variable name is refused", async () => {
  const dir = await installed();
  assert.match((await run(["doctor", dir], { MY_TOKEN: TOKEN }, cleanRoutes(), dir)).err, /token_missing/);
  assert.match((await run(["doctor", dir, "--token-env", "UNSET"], {}, cleanRoutes(), dir)).err, /token_missing/);
  const bad = await run(["doctor", dir, "--token-env", "A B"], {}, cleanRoutes(), dir);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /environment variable/);
});

test("doctor with no project.yaml, an unknown option, or two directories fails with a clear line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-cli-"));
  const none = await run(["doctor", dir], {}, {}, dir);
  assert.equal(none.code, 1);
  assert.match(none.err, /^kiln doctor:/);
  assert.equal((await run(["doctor", "--nope"], {}, {}, dir)).code, 2);
  assert.equal((await run(["doctor", "a", "b"], {}, {}, dir)).code, 2);
});

test("install exits 1 and names the file when a directory changed during the run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-cli-"));
  const outside = await mkdtemp(join(tmpdir(), "kiln-cli-out-"));
  let done = false;
  let out = "";
  let err = "";
  const code = await runCli(["install", dir], { stdout: (s) => (out += s), stderr: (s) => (err += s) }, {
    env: {}, cwd: dir, clock: () => new Date(), fetch: fakeFetch({}),
    installHooks: { beforeOpen: async (rel) => {
      if (rel !== "scripts/verify" || done) return;
      done = true;
      await rename(join(dir, "scripts"), join(dir, "scripts.real"));
      await symlink(outside, join(dir, "scripts"));
    } },
  });
  assert.equal(code, 1);
  assert.match(err, /error install_target_changed: a directory of scripts\/verify changed/);
  assert.match(out, /created/);
});

test("install refuses a symlinked directory that was already there", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-cli-"));
  await symlink(await mkdtemp(join(tmpdir(), "kiln-cli-out-")), join(dir, "scripts"));
  const r = await run(["install", dir], {}, {}, dir);
  assert.equal(r.code, 1);
  assert.match(r.err, /^kiln install:/);
});

test("install exits 1 for a changed directory even when the doctor part is clean", async () => {
  const dir = await installed();
  const file = join(dir, ".kiln/project.yaml");
  await writeFile(file, (await readFile(file, "utf8")).replace("REPLACE-WITH-CODEX-MODEL-ID", "gpt-5.1-codex").replace("REPLACE-WITH-CLAUDE-MODEL-ID", "claude-sonnet-4-5"));
  await writeFile(join(dir, ".github/workflows/ci.yml"), wf("  push:\n  pull_request:"));
  const outside = await mkdtemp(join(tmpdir(), "kiln-cli-out-"));
  let done = false;
  let err = "";
  const code = await runCli(["install", dir, "--token-env", "T"], { stdout: () => {}, stderr: (s) => (err += s) }, {
    env: { T: TOKEN, ANTHROPIC_API_KEY: "k-0123456789" }, cwd: dir, clock: () => new Date(), fetch: fakeFetch(cleanRoutes({ "ci.yml": wf("  push:\n  pull_request:") })),
    installHooks: { beforeOpen: async (rel) => {
      if (rel !== "scripts/verify" || done) return;
      done = true;
      await rename(join(dir, "scripts"), join(dir, "scripts.real"));
      await symlink(outside, join(dir, "scripts"));
    } },
  });
  assert.match(err, /install_target_changed/);
  assert.doesNotMatch(err, /error (?!install_target_changed)/, "the doctor part had no error of its own");
  assert.equal(code, 1);
});
