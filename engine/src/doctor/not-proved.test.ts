import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NOT_PROVED } from "./not-proved.ts";
import type { NotProvedId } from "./not-proved.ts";
import { cleanRoutes, codes, doctor, fakeClient, json, REPO, wf } from "./test-fixtures.ts";
import { FINDING_CLASS } from "./types.ts";

const textOf = (id: NotProvedId): string => NOT_PROVED.find((n) => n.id === id)?.text ?? "";
const withWf = (files: Record<string, string>) => cleanRoutes(files);

test("the list names exactly these statements and no others", () => {
  assert.deepEqual(NOT_PROVED.map((n) => n.id), ["environment_reviewers", "yaml_anchors", "reusable_not_followed", "workflow_subdirectories", "list_limit", "install_swap", "user_token_prefix"]);
});

test("not proved: environment reviewers", async () => {
  assert.equal(textOf("environment_reviewers"), "A job with `environment:` that uses a secret is not checked for required reviewers: it is only reported as ci_environment_unverified.");
  const job = "    environment: prod\n    env:\n      X: ${{ secrets.A }}\n";
  const r = await doctor({ routes: withWf({ "ci.yml": wf("  push:", job) }) });
  assert.equal(r.ok, true);
  assert.ok(codes(r, "info").includes("ci_environment_unverified"));
});

test("not proved: YAML anchors", async () => {
  assert.equal(textOf("yaml_anchors"), "A workflow that uses YAML anchors or aliases is refused as unparsable, even when it is safe.");
  const safe = "name: CI\non: push\njobs:\n  test:\n    name: ci/test\n    runs-on: &r ubuntu-latest\n    steps: [{ run: a }]\n  other:\n    runs-on: *r\n    steps: [{ run: a }]\n";
  assert.ok(codes(await doctor({ routes: withWf({ "ci.yml": safe }) }), "error").includes("workflow_unparsable"));
});

test("not proved: reusable workflows are not followed", async () => {
  assert.equal(textOf("reusable_not_followed"), "A reusable workflow called with `uses:` is not followed: its triggers and its secrets are not checked.");
  const callee = "name: R\non:\n  workflow_call:\njobs:\n  r:\n    runs-on: x\n    steps:\n      - run: echo ${{ secrets.NPM_TOKEN }}\n";
  const caller = "name: CI\non: push\njobs:\n  test:\n    name: ci/test\n    runs-on: x\n    steps: [{ run: a }]\n  call:\n    uses: ./.github/workflows/r.yml\n";
  const r = await doctor({ routes: withWf({ "ci.yml": caller, "r.yml": callee }) });
  assert.equal(r.findings.some((f) => f.code === "ci_secret_on_kiln"), false);
  assert.equal(r.ok, true);
});

test("not proved: workflow subdirectories are ignored", async () => {
  assert.equal(textOf("workflow_subdirectories"), "Only files directly in .github/workflows are read; files in subdirectories are ignored, as GitHub ignores them.");
  const nested = wf("  push:", "    env:\n      X: ${{ secrets.A }}\n");
  const src = {
    async list() { return [{ path: "ci.yml", kind: "file" as const }, { path: "sub/bad.yml", kind: "file" as const }]; },
    async read(p: string) { return Buffer.from(p === "ci.yml" ? wf("  push:") : nested); },
  };
  const r = await doctor({ token: undefined, client: undefined, localWorkflows: src, requireToken: false });
  assert.deepEqual(codes(r, "error"), []);
});

test("not proved: a list over 1000 entries is refused, 1000 is read", async () => {
  assert.equal(textOf("list_limit"), "An answer that lists more than 1000 entries is refused, not paged.");
  const runs = (n: number) => json(200, { total_count: n, check_runs: Array.from({ length: n }, (_, i) => ({ name: `r${i}` })) });
  const at = `/repos/${REPO}/commits/0123456789abcdef0123456789abcdef01234567/check-runs?per_page=100`;
  assert.deepEqual(codes(await doctor({ routes: { ...cleanRoutes(), [at]: runs(1000) } }), "error"), []);
  assert.deepEqual(codes(await doctor({ routes: { ...cleanRoutes(), [at]: runs(1001) } }), "error"), ["checks_malformed"]);
});

test("not proved: a directory swapped while install runs is detected, not prevented", async () => {
  assert.equal(textOf("install_swap"), "A directory of the target swapped for a symlink while install runs is reported as install_target_changed only if it is still swapped after the write; a swap that is undone before then is not detected, and the file stays outside the target. Nothing is prevented.");
  const { mkdtemp, mkdir, rename, symlink, stat } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { installKit } = await import("./install.ts");
  const dir = await mkdtemp(join(tmpdir(), "kiln-sw-"));
  const outside = await mkdtemp(join(tmpdir(), "kiln-out-"));
  let swapped = false;
  const r = await installKit({ target: dir, hooks: { beforeOpen: async (rel) => {
    if (rel !== "scripts/verify" || swapped) return;
    swapped = true;
    await rename(join(dir, "scripts"), join(dir, "scripts.real"));
    await symlink(outside, join(dir, "scripts"));
  } } });
  assert.deepEqual(r.changed, ["scripts/verify"]);
  assert.ok((await stat(join(outside, "verify"))).isFile(), "the write was not prevented: it landed outside");
  void mkdir;

  // The limit, as behaviour: the swap is undone before the second check, so nothing is reported.
  const dir2 = await mkdtemp(join(tmpdir(), "kiln-sw-"));
  const outside2 = await mkdtemp(join(tmpdir(), "kiln-out-"));
  const { unlink } = await import("node:fs/promises");
  const r2 = await installKit({ target: dir2, hooks: {
    beforeOpen: async (rel) => {
      if (rel !== "scripts/verify") return;
      await rename(join(dir2, "scripts"), join(dir2, "scripts.real"));
      await symlink(outside2, join(dir2, "scripts"));
    },
    afterWrite: async (rel) => {
      if (rel !== "scripts/verify") return;
      await unlink(join(dir2, "scripts"));
      await rename(join(dir2, "scripts.real"), join(dir2, "scripts"));
    },
  } });
  assert.deepEqual(r2.changed, [], "an undone swap is not detected");
  assert.ok(r2.created.includes("scripts/verify"));
  assert.ok((await stat(join(outside2, "verify"))).isFile(), "the file is outside the target");
  await assert.rejects(stat(join(dir2, "scripts", "verify")));
});

test("not proved: a non-ghs_ token is refused by prefix alone, even when GitHub accepts it", async () => {
  assert.equal(textOf("user_token_prefix"), "A token that does not start with ghs_ is refused by its prefix alone, even when GitHub would accept it.");
  // The text says "without asking GitHub": the doctor must not need an answer to refuse it.
  const fake = fakeClient(cleanRoutes());
  const r = await doctor({ token: `ghp_${"a1B2c3D4e5".repeat(4)}`, client: fake });
  assert.ok(codes(r, "error").includes("token_not_installation"));
  assert.deepEqual(codes(r, "error"), ["token_not_installation"], "every other probe passes, so the prefix rule alone refuses");
});

test("kiln doctor prints every not-proved statement", async () => {
  const { runCli } = await import("../cli/commands.ts");
  let out = "";
  await runCli(["doctor", "/nonexistent-kiln-dir"], { stdout: (s) => (out += s), stderr: () => {} }, { env: {}, cwd: "/", clock: () => new Date() });
  // A missing project stops before the report; the statements come with a report, so use a real project.
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { installKit } = await import("./install.ts");
  const dir = await mkdtemp(join(tmpdir(), "kiln-np-"));
  await installKit({ target: dir });
  out = "";
  await runCli(["doctor", dir], { stdout: (s) => (out += s), stderr: () => {} }, { env: {}, cwd: dir, clock: () => new Date() });
  for (const n of NOT_PROVED) assert.ok(out.includes(`not proved: ${n.text}\n`), n.id);
});

// FINDING_CLASS (L11, L38): the table is pinned, and it must match the codes the source emits.
const EXPECTED: Record<string, string> = {
  contract_invalid: "config", repo_unsupported: "config", placeholder_left: "config", remote_invalid: "config", required_checks_empty: "config",
  app_login_missing: "config", app_login_shape: "config", app_login_mismatch: "policy", app_login_unproven: "infra",
  token_missing: "config", evaluator_missing: "config", evaluator_runtime: "config", evaluator_same_model: "policy", evaluator_key_missing: "config", evaluator_app_missing: "config", token_shape: "config", token_not_installation: "policy", token_is_user: "policy",
  token_unproven: "policy", token_repo_scope: "policy", token_rejected: "infra", base_unreadable: "infra",
  checks_unreadable: "infra", checks_malformed: "infra", github_unreachable: "infra", workflows_unreadable: "infra",
  workflow_unparsable: "policy", check_no_workflow: "policy", check_not_provable: "policy", check_no_trigger: "policy",
  check_filtered: "policy", ci_secret_on_kiln: "policy", ci_environment_unverified: "info", protection_mismatch: "policy",
  protection_unverified: "info",
  guardrail_unguarded: "policy", guardrail_unresolved: "policy", guardrail_limit: "config", guardrail_unreadable: "infra",
  guardrail_format_unread: "config", guardrail_cycle: "config", guardrail_source_worktree: "config",
};

test("FINDING_CLASS is exactly the pinned table (a changed class or a new code turns this red)", () => {
  assert.deepEqual({ ...FINDING_CLASS }, EXPECTED);
});

test("every finding code the source emits is classified, and every classified code is emitted", async () => {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const files = ["app-login", "ci-secrets", "doctor", "required-checks", "token-checks", "workflows", "../run/evaluator-config", "guardrail-check", "node-manifest", ...["context", "reach", "scan", "packages", "resolve"].map((f) => `guardrail-resolve/${f}`)];
  const emitted = new Set<string>();
  for (const f of files) {
    const text = await readFile(`${dir}${f}.ts`, "utf8");
    for (const m of text.matchAll(/(?:\berr|\bbad|\bissue)\((?:"(?:error|warn|info)", )?"([a-z_]+)"|code: "([a-z_]+)"/g)) emitted.add(m[1] ?? m[2] ?? "");
    for (const m of text.matchAll(/\bissue\([^,]+, "([a-z_]+)"/g)) emitted.add(m[1] ?? "");
  }
  for (const code of emitted) assert.ok(code in FINDING_CLASS, `unclassified: ${code}`);
  for (const code of Object.keys(FINDING_CLASS)) assert.ok(emitted.has(code), `never emitted: ${code}`);
});
