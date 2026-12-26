import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../cli/commands.ts";
import { appLoginProblem, checkAppLogin } from "./app-login.ts";
import { cleanRoutes, fakeClient, json, REPO, TOKEN, wf } from "./test-fixtures.ts";
import type { Routes } from "./test-fixtures.ts";

const codesOf = (fs: readonly { code: string }[]): string[] => fs.map((f) => f.code);
const appRoute = (slug: string, id: number | string): Routes => ({ [`/apps/${slug}`]: json(200, { id, slug }) });

test("appLoginProblem accepts <slug>[bot] and refuses everything else", () => {
  assert.equal(appLoginProblem("my-kiln-app[bot]"), undefined);
  for (const bad of ["my-kiln-app", "My-App[bot]", "[bot]", "a b[bot]", "app[bot] ", "app[bot]x", "-app[bot]", `${"a".repeat(41)}[bot]`]) {
    assert.match(appLoginProblem(bad) ?? "", /<slug>\[bot\]/, bad);
  }
});

test("a missing or malformed login is reported without asking GitHub", async () => {
  const client = fakeClient({});
  assert.deepEqual(codesOf(await checkAppLogin(client, { login: undefined, appId: "7" })), ["app_login_missing"]);
  assert.deepEqual(codesOf(await checkAppLogin(client, { login: "", appId: "7" })), ["app_login_missing"]);
  assert.deepEqual(codesOf(await checkAppLogin(client, { login: "kiln-bot", appId: "7" })), ["app_login_shape"]);
  assert.deepEqual(client.calls, []);
});

test("the login of the App the token was made for passes", async () => {
  const client = fakeClient(appRoute("kiln-app", 42));
  assert.deepEqual(await checkAppLogin(client, { login: "kiln-app[bot]", appId: "42" }), []);
  assert.deepEqual(client.calls, ["/apps/kiln-app"]);
});

test("the login of another App, or of no App, does not match the token", async () => {
  const other = await checkAppLogin(fakeClient(appRoute("other-app", 43)), { login: "other-app[bot]", appId: "42" });
  assert.deepEqual(codesOf(other), ["app_login_mismatch"]);
  assert.match(other[0]?.message ?? "", /id 43.*App id 42/);
  const none = await checkAppLogin(fakeClient({}), { login: "ghost[bot]", appId: "42" });
  assert.deepEqual(codesOf(none), ["app_login_mismatch"]);
});

test("an answer that is not an App is unproven, never fine", async () => {
  for (const answer of [json(403, {}), json(200, { slug: "x" }), json(200, { id: "42" }), json(200, "text"), json(500)]) {
    const r = await checkAppLogin(fakeClient({ "/apps/kiln-app": answer }), { login: "kiln-app[bot]", appId: "42" });
    assert.deepEqual(codesOf(r), ["app_login_unproven"], JSON.stringify(answer));
  }
});

// Through the entry: the doctor command, with the App in the environment.
async function fakeProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-login-"));
  const run = async (args: string[]) => await runCli(args, { stdout: () => {}, stderr: () => {} }, { env: {}, cwd: dir, clock: () => new Date(), fetch: async () => new Response("", { status: 404 }) });
  await run(["install", dir, "--id", "app", "--remote", `github.com/${REPO}`]);
  await mkdir(join(dir, ".github/workflows"), { recursive: true });
  const file = join(dir, ".kiln/project.yaml");
  await writeFile(file, (await readFile(file, "utf8")).replace("REPLACE-WITH-CODEX-MODEL-ID", "gpt-5.1-codex").replace("REPLACE-WITH-CLAUDE-MODEL-ID", "claude-sonnet-4-5"));
  return dir;
}

async function doctorWith(dir: string, env: Record<string, string>, routes: Routes) {
  let out = "";
  let err = "";
  const fetch: typeof globalThis.fetch = async (url) => {
    const r = routes[String(url).replace("https://api.github.com", "")];
    const res = r === undefined ? json(404, { message: "Not Found" }) : typeof r === "function" ? r() : r;
    return new Response(res.body === undefined ? "" : JSON.stringify(res.body), { status: res.status });
  };
  const code = await runCli(["doctor", dir, "--token-env", "T"], { stdout: (s) => (out += s), stderr: (s) => (err += s) }, { env: { T: TOKEN, ANTHROPIC_API_KEY: "k-0123456789", ...env }, cwd: dir, clock: () => new Date(), fetch });
  return { code, out, err };
}

test("kiln doctor with the App in the environment reports a missing, a malformed and a mismatching login", async () => {
  const dir = await fakeProject();
  const routes: Routes = { ...cleanRoutes({ "ci.yml": wf("  push:\n  pull_request:") }), ...appRoute("kiln-app", 42) };
  const ok = await doctorWith(dir, { KILN_GITHUB_APP_ID: "42", KILN_GITHUB_APP_LOGIN: "kiln-app[bot]" }, routes);
  assert.equal(ok.code, 0, ok.err);
  const missing = await doctorWith(dir, { KILN_GITHUB_APP_ID: "42" }, routes);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /app_login_missing/);
  const shape = await doctorWith(dir, { KILN_GITHUB_APP_ID: "42", KILN_GITHUB_APP_LOGIN: "kiln-app" }, routes);
  assert.match(shape.err, /app_login_shape/);
  const wrong = await doctorWith(dir, { KILN_GITHUB_APP_ID: "41", KILN_GITHUB_APP_LOGIN: "kiln-app[bot]" }, routes);
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /app_login_mismatch/);
});

test("kiln doctor without the App in the environment does not look at the login", async () => {
  const dir = await fakeProject();
  const r = await doctorWith(dir, {}, cleanRoutes({ "ci.yml": wf("  push:\n  pull_request:") }));
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out + r.err, /app_login/);
});
