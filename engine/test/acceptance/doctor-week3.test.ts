// Week 3 acceptance (spec 11): `kiln doctor` errors on a maintainer PAT, through the production CLI entry (`runCli`), the real project file and the real
// GitHub client; only `fetch` is scripted.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../../src/cli/commands.ts";
import { PROJECT } from "../../src/start/process-kit.ts";

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiln-doctor-"));
  mkdirSync(join(dir, ".kiln"));
  writeFileSync(join(dir, ".kiln", "project.yaml"), PROJECT);
  return dir;
}
async function doctor(token: string, fetch: typeof globalThis.fetch): Promise<{ code: number; out: string; err: string }> {
  const dir = project();
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["doctor", dir, "--token-env", "KILN_TEST_TOKEN"], { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, { env: { KILN_TEST_TOKEN: token }, cwd: dir, clock: () => new Date(), fetch });
  return { code, out: out.join(""), err: err.join("") };
}
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("a classic personal access token of a maintainer (ghp_) is an error: exit 1, token_not_installation", async () => {
  const asked: string[] = [];
  const r = await doctor(`ghp_${"a1B2c3D4e5".repeat(4)}`, async (i) => { asked.push(String(i)); return json(200, { login: "maintainer" }); });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /token_not_installation/);
  assert.match(r.out, /kiln doctor: errors found/);
});

test("a token that GitHub says is a person's (GET /user answers 200) is an error even when its prefix looks like an installation's", async () => {
  const r = await doctor(`ghs_${"a1B2c3D4e5".repeat(4)}`, async (i) => {
    const path = new URL(String(i)).pathname;
    return path === "/user" ? json(200, { login: "maintainer" }) : json(404, { message: "Not Found" });
  });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /token_is_user/);
});
