import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanRoutes, codes, doctor, fakeClient, json, memorySource, projectYaml, REPO, SHA, TOKEN, wf } from "./test-fixtures.ts";
import type { Routes } from "./test-fixtures.ts";
import { createGithubClient, GithubError } from "./github.ts";

const errs = (r: { findings: readonly { code: string; level: string }[] }, level = "error") => r.findings.filter((f) => f.level === level).map((f) => f.code);
// With no usable token and no local source, "no workflow source" is also reported; the tests below are about the token.
const noSource = (r: { findings: readonly { code: string; level: string }[] }) => errs(r).filter((c) => c !== "workflows_unreadable");
const withWf = (text: string): Routes => cleanRoutes({ "ci.yml": text });

test("positive control: a clean fixture has no error and no warning", async () => {
  const r = await doctor();
  assert.deepEqual(r.findings.filter((f) => f.level !== "info"), []);
  assert.equal(r.ok, true);
});

// AC 1: a maintainer's PAT is an error. Each of the three proofs is its own rule.
for (const prefix of ["ghp_", "github_pat_", "gho_", "ghu_"]) {
  test(`AC1: a token that starts ${prefix} is refused by the prefix rule alone`, async () => {
    const r = await doctor({ token: `${prefix}${"a1B2c3D4e5".repeat(4)}` });
    assert.deepEqual(errs(r), ["token_not_installation"]);
    assert.equal(r.ok, false);
  });
}

test("AC1: GET /user answering 200 refuses a token that has the ghs_ prefix", async () => {
  const routes = { ...cleanRoutes(), "/user": json(200, { login: "maintainer" }) };
  const r = await doctor({ routes });
  assert.deepEqual(errs(r), ["token_is_user"]);
});

test("AC1: /installation/repositories not answering 200 leaves the token unproven", async () => {
  for (const answer of [json(403, { message: "no" }), json(404), json(200, { repositories: "x" }), json(200, { repositories: [{ full_name: 5 }] })]) {
    const r = await doctor({ routes: { ...cleanRoutes(), "/installation/repositories?per_page=100": answer } });
    assert.deepEqual(errs(r), ["token_unproven"], JSON.stringify(answer));
  }
});

test("AC1: an installation that reaches another or more repositories is refused", async () => {
  const at = "/installation/repositories?per_page=100";
  for (const repos of [[{ full_name: "acme/other" }], [{ full_name: REPO }, { full_name: "acme/b" }], []]) {
    const r = await doctor({ routes: { ...cleanRoutes(), [at]: json(200, { repositories: repos }) } });
    assert.deepEqual(errs(r), ["token_repo_scope"]);
  }
  const same = await doctor({ routes: { ...cleanRoutes(), [at]: json(200, { repositories: [{ full_name: "ACME/App" }] }) } });
  assert.equal(same.ok, true, "the repository name is compared without case");
});

test("a token with a bad shape is refused before any request", async () => {
  const client = fakeClient(cleanRoutes());
  for (const token of ["short", `ghs_${"a".repeat(5000)}`, "ghs_has space in it 12345678"]) {
    const r = await doctor({ token, client });
    assert.deepEqual(noSource(r), ["token_shape"]);
  }
  assert.deepEqual(client.calls, []);
});

test("a 401 on /user is a rejected token (infra), and nothing else is asked", async () => {
  const client = fakeClient({ ...cleanRoutes(), "/user": json(401, { message: "Bad credentials" }) });
  const r = await doctor({ client });
  assert.deepEqual(noSource(r), ["token_rejected"]);
  assert.deepEqual(client.calls, ["/user"]);
});

// AC 3: a token that cannot read check-runs is refused.
const CHECKS = `/repos/${REPO}/commits/${SHA}/check-runs?per_page=100`;
for (const status of [401, 403, 404, 500]) {
  test(`AC3: check-runs answering ${status} is refused`, async () => {
    const r = await doctor({ routes: { ...cleanRoutes(), [CHECKS]: json(status, { message: "x" }) } });
    assert.deepEqual(errs(r), ["checks_unreadable"]);
  });
}

test("AC3: check-runs with a malformed 200 body is refused", async () => {
  for (const body of [{}, { total_count: 1 }, { total_count: "1", check_runs: [] }, { total_count: 1, check_runs: [{}] }, [], "x"]) {
    const r = await doctor({ routes: { ...cleanRoutes(), [CHECKS]: json(200, body) } });
    assert.deepEqual(errs(r), ["checks_malformed"], JSON.stringify(body));
  }
});

test("AC3: check-runs is read on the sha of the base head, and only that sha is accepted", async () => {
  const client = fakeClient(cleanRoutes());
  await doctor({ client });
  assert.ok(client.calls.includes(CHECKS));
  for (const sha of ["../../etc", "XYZ", "abc", `${SHA}0`]) {
    const r = await doctor({ routes: { ...cleanRoutes(), [`/repos/${REPO}/branches/main`]: json(200, { commit: { sha } }) } });
    assert.deepEqual(noSource(r), ["base_unreadable"], sha);
  }
});

test("no answer from GitHub is an infra error and is never read as success", async () => {
  const client = { async get(): Promise<never> { throw new GithubError("TIMEOUT", "no answer"); } };
  const r = await doctor({ client });
  assert.equal(r.ok, false);
  assert.ok(codes(r, "error").includes("github_unreachable"));
});

test("without a token: doctor errors, install only warns, and workflows are read from the local source", async () => {
  const local = memorySource({ "ci.yml": wf("  push:\n    paths: ['src/**']") });
  const d = await doctor({ token: undefined, client: undefined, localWorkflows: local });
  assert.deepEqual(errs(d), ["token_missing", "check_filtered"]);
  const i = await doctor({ token: undefined, client: undefined, localWorkflows: local, requireToken: false });
  assert.deepEqual(errs(i), ["check_filtered"]);
  assert.deepEqual(errs(i, "warn"), ["token_missing"]);
});

// AC 2: filters. Each key on each event is its own case.
for (const event of ["push", "pull_request", "pull_request_target"]) {
  for (const key of ["paths", "paths-ignore", "branches", "branches-ignore"]) {
    test(`AC2: ${event} with ${key} is refused`, async () => {
      const r = await doctor({ routes: withWf(wf(`  ${event}:\n    ${key}: ['x/**']`)) });
      assert.deepEqual(errs(r), ["check_filtered"]);
      assert.match(r.findings.find((f) => f.level === "error")?.message ?? "", new RegExp(`${event} by ${key}`));
    });
  }
}

test("AC2: control: no filter, and a job-level if:, passes in every form of on:", async () => {
  for (const on of ["  push:", "  pull_request:\n    types: [opened, synchronize]", "  pull_request_target:"]) {
    assert.equal((await doctor({ routes: withWf(wf(on, "    if: github.event_name == 'push'\n")) })).ok, true, on);
  }
  assert.equal((await doctor({ routes: withWf("name: CI\non: push\njobs:\n  test:\n    name: ci/test\n    runs-on: x\n    steps: [{ run: a }]\n") })).ok, true);
  assert.equal((await doctor({ routes: withWf("name: CI\non: [push, pull_request]\njobs:\n  test:\n    name: ci/test\n    runs-on: x\n    steps: [{ run: a }]\n") })).ok, true);
});

test("AC2: a filter on an event that cannot create the check (schedule) does not matter, a filter on a second PR event does", async () => {
  assert.equal((await doctor({ routes: withWf(wf("  pull_request:\n  schedule:\n    - cron: '0 0 * * *'")) })).ok, true);
  const r = await doctor({ routes: withWf(wf("  pull_request:\n  push:\n    branches: [main]")) });
  assert.deepEqual(errs(r), ["check_filtered"]);
});

test("a filter in a workflow that does not produce the required check does not matter", async () => {
  const routes = cleanRoutes({ "ci.yml": wf("  push:"), "docs.yml": "name: docs\non:\n  push:\n    paths: ['docs/**']\njobs:\n  docs:\n    runs-on: x\n    steps: [{ run: a }]\n" });
  assert.equal((await doctor({ routes })).ok, true);
});

test("a workflow with no push or pull_request trigger never creates the check", async () => {
  const r = await doctor({ routes: withWf(wf("  workflow_dispatch:")) });
  assert.deepEqual(errs(r), ["check_no_trigger"]);
});

test("which job a name means: name:, else the id; exact; dynamic names are not provable", async () => {
  const idOnly = "name: CI\non: push\njobs:\n  test:\n    runs-on: x\n    steps: [{ run: a }]\n";
  assert.equal((await doctor({ projectYaml: projectYaml({ checks: ["test"] }), routes: withWf(idOnly) })).ok, true);
  assert.deepEqual(errs(await doctor({ projectYaml: projectYaml({ checks: ["Test"] }), routes: withWf(idOnly) })), ["check_no_workflow"]);
  assert.deepEqual(errs(await doctor({ projectYaml: projectYaml({ checks: ["lint"] }) })), ["check_no_workflow"]);
  const named = "name: CI\non: push\njobs:\n  test:\n    name: ci/test\n    runs-on: x\n    steps: [{ run: a }]\n";
  assert.deepEqual(errs(await doctor({ projectYaml: projectYaml({ checks: ["test"] }), routes: withWf(named) })), ["check_no_workflow"], "a job with a name is not matched by its id");
  const matrix = "name: CI\non: push\njobs:\n  test:\n    strategy:\n      matrix: { v: [1, 2] }\n    runs-on: x\n    steps: [{ run: a }]\n";
  assert.deepEqual(errs(await doctor({ projectYaml: projectYaml({ checks: ["test (1)"] }), routes: withWf(matrix) })), ["check_not_provable"]);
  const expr = "name: CI\non: push\njobs:\n  t:\n    name: build-${{ matrix.v }}\n    runs-on: x\n    steps: [{ run: a }]\n";
  assert.deepEqual(errs(await doctor({ projectYaml: projectYaml({ checks: ["build-1"] }), routes: withWf(expr) })), ["check_not_provable"]);
  const reusable = "name: CI\non: push\njobs:\n  call:\n    uses: ./.github/workflows/x.yml\n";
  assert.deepEqual(errs(await doctor({ projectYaml: projectYaml({ checks: ["call / test"] }), routes: withWf(reusable) })), ["check_not_provable"]);
});

test("workflows that cannot be read are errors: anchors, a symlink, a bad name, bad UTF-8, a non-mapping", async () => {
  for (const text of ["a: &x 1\nb: *x\n", "- a\n- b\n", "on: [push\n"]) {
    assert.ok(codes(await doctor({ routes: withWf(text) }), "error").includes("workflow_unparsable"), text);
  }
  const src = { async list() { return [{ path: "a.yml", kind: "symlink" as const }, { path: "b.yml", kind: "submodule" as const }]; }, async read() { return undefined; } };
  const r = await doctor({ token: undefined, client: undefined, localWorkflows: src });
  assert.equal(codes(r, "error").filter((c) => c === "workflows_unreadable").length, 2);
  const bad = { async list() { return [{ path: "a.yml", kind: "file" as const }]; }, async read() { return Buffer.from([0xff, 0xfe]); } };
  assert.ok(codes(await doctor({ token: undefined, client: undefined, localWorkflows: bad }), "error").includes("workflow_unparsable"));
  const odd = memorySource({ "we ird.yml": "on: push\n" });
  assert.ok(codes(await doctor({ token: undefined, client: undefined, localWorkflows: odd }), "error").includes("workflows_unreadable"));
});

test("a workflow directory over the file limit, and a missing directory, are refused", async () => {
  const many = memorySource(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`w${i}.yml`, "on: push\n"])));
  assert.ok(codes(await doctor({ token: undefined, client: undefined, localWorkflows: many }), "error").includes("workflows_unreadable"));
  const none = await doctor({ routes: { ...cleanRoutes(), [`/repos/${REPO}/contents/.github/workflows?ref=${SHA}`]: json(404) } });
  assert.deepEqual(errs(none), ["check_no_workflow"]);
  const broken = await doctor({ routes: { ...cleanRoutes(), [`/repos/${REPO}/contents/.github/workflows?ref=${SHA}`]: json(200, { not: "a list" }) } });
  assert.ok(codes(broken, "error").includes("workflows_unreadable"));
});

// Secrets in CI (spec 7.2 c).
const secretJob = (use: string) => `    env:\n      X: ${use}\n`;
test("secrets: a repo secret in a job that can run on kiln/* is an error, in every spelling", async () => {
  for (const use of ["${{ secrets.NPM_TOKEN }}", "${{ secrets .NPM_TOKEN }}", "${{ secrets['NPM_TOKEN'] }}", "${{ toJSON(secrets) }}", "${{ SECRETS.npm_token }}"]) {
    const r = await doctor({ routes: withWf(wf("  push:\n  pull_request:", secretJob(JSON.stringify(use)))) });
    assert.deepEqual(errs(r), ["ci_secret_on_kiln"], use);
  }
  const inherit = "name: CI\non: push\njobs:\n  test:\n    name: ci/test\n    uses: ./.github/workflows/r.yml\n    secrets: inherit\n";
  assert.ok(codes(await doctor({ routes: withWf(inherit) }), "error").includes("ci_secret_on_kiln"));
});

test("secrets: GITHUB_TOKEN, a workflow that cannot reach kiln/*, and a job with an environment are not errors", async () => {
  const tok = secretJob("${{ secrets.GITHUB_TOKEN }}");
  assert.equal((await doctor({ routes: withWf(wf("  push:", tok)) })).ok, true);
  const use = secretJob("${{ secrets.NPM_TOKEN }}");
  assert.equal((await doctor({ routes: withWf(wf("  push:\n    branches: [main]", use)) })).findings.some((f) => f.code === "ci_secret_on_kiln"), false);
  const sched = wf("  schedule:\n    - cron: '0 0 * * *'\n  workflow_dispatch:", use);
  assert.equal((await doctor({ routes: withWf(sched) })).findings.some((f) => f.code === "ci_secret_on_kiln"), false);
  const env = await doctor({ routes: withWf(wf("  push:", `    environment: prod\n${use}`)) });
  assert.equal(env.ok, true);
  assert.ok(errs(env, "info").includes("ci_environment_unverified"));
});

test("secrets: kiln/* branch filters: kiln/** reaches, main does not, and a pattern the matcher refuses counts as reaching", async () => {
  const use = secretJob("${{ secrets.NPM_TOKEN }}");
  for (const [b, hit] of [["'kiln/**'", true], ["'**'", true], ["main", false], ["'!main'", true], ["'release/*'", false]] as const) {
    const r = await doctor({ routes: withWf(wf(`  push:\n    branches: [${b}]`, use)) });
    assert.equal(r.findings.some((f) => f.code === "ci_secret_on_kiln"), hit, b);
  }
});

test("secrets: a secret at the top of the workflow (outside jobs) is an error", async () => {
  const text = "name: CI\non: push\nenv:\n  X: ${{ secrets.A }}\njobs:\n  test:\n    name: ci/test\n    environment: prod\n    runs-on: x\n    steps: [{ run: a }]\n";
  assert.deepEqual(errs(await doctor({ routes: withWf(text) })), ["ci_secret_on_kiln"]);
});

// Contract.
test("contract: an invalid project.yaml, a REPLACE placeholder and a bad remote are refused", async () => {
  assert.deepEqual(errs(await doctor({ projectYaml: "kiln: 2\n" })), ["contract_invalid"]);
  assert.deepEqual(errs(await doctor({ projectYaml: projectYaml().replace("codex-model-a", "REPLACE-WITH-X") })), ["placeholder_left"]);
  for (const remote of ["gitlab.com/a/b", "github.com/a", "github.com/a/b/c", "github.com/a/b?x=1"]) {
    assert.deepEqual(errs(await doctor({ projectYaml: projectYaml({ remote }) })), ["remote_invalid"], remote);
  }
  const writable = projectYaml().replace("writable_paths: [coverage]", "writable_paths: [scripts]");
  assert.deepEqual(errs(await doctor({ projectYaml: writable })), ["contract_invalid"]);
});

test("contract: empty required_checks warns", async () => {
  const r = await doctor({ projectYaml: projectYaml({ checks: [] }) });
  assert.deepEqual(errs(r, "warn"), ["required_checks_empty"]);
});

// Branch protection.
test("protection: compared when readable, a note when not", async () => {
  const path = `/repos/${REPO}/branches/main/protection/required_status_checks`;
  const same = await doctor({ routes: { ...cleanRoutes(), [path]: json(200, { contexts: ["ci/test"], checks: [{ context: "ci/test" }] }) } });
  assert.deepEqual(same.findings.filter((f) => f.level !== "info"), []);
  const diff = await doctor({ routes: { ...cleanRoutes(), [path]: json(200, { contexts: ["ci/lint"] }) } });
  assert.deepEqual(errs(diff, "warn"), ["protection_mismatch", "protection_mismatch"]);
  assert.equal(diff.ok, true);
  assert.deepEqual(errs(await doctor(), "info"), ["protection_unverified"]);
  const bad = await doctor({ routes: { ...cleanRoutes(), [path]: json(200, { contexts: 5 }) } });
  assert.deepEqual(errs(bad, "info"), ["protection_unverified"]);
});

// Redaction.
test("the token never appears in a report, even when GitHub echoes it or a name contains it", async () => {
  const echo: typeof fetch = async (url) => {
    const body = JSON.stringify({ message: `Bad token ${TOKEN} for ${String(url)}`, Authorization: `Bearer ${TOKEN}` });
    return new Response(body, { status: 403 });
  };
  const client = createGithubClient({ token: TOKEN, fetch: echo });
  const r1 = await doctor({ client });
  assert.equal(JSON.stringify(r1).includes(TOKEN), false);
  assert.equal(r1.ok, false);
  const r2 = await doctor({ projectYaml: projectYaml({ checks: [TOKEN, "ghp_AbCdEf0123456789AbCdEf0123"] }) });
  assert.equal(JSON.stringify(r2).includes(TOKEN), false);
  assert.equal(JSON.stringify(r2).includes("ghp_AbCdEf"), false);
  assert.ok(r2.findings.length > 0);
});

test("a message is one line without control characters and is bounded", async () => {
  const r = await doctor({ projectYaml: projectYaml({ checks: ["a\nb\u2028c\u0007" + "x".repeat(900)] }) });
  for (const f of r.findings) {
    assert.doesNotMatch(f.message, /[\u0000-\u001f\u007f\u2028\u2029]/);
    assert.ok(f.message.length <= 400);
  }
});

// Cases that killed surviving mutants of the first mutation run (L45, L111).
test("/installation/repositories with a good body but a non-200 status is still unproven", async () => {
  const at = "/installation/repositories?per_page=100";
  for (const status of [403, 404, 500]) {
    const r = await doctor({ routes: { ...cleanRoutes(), [at]: json(status, { repositories: [{ full_name: REPO }] }) } });
    assert.deepEqual(errs(r), ["token_unproven"], String(status));
  }
});

test("secrets: every event that can run on a kiln/* branch reaches it, a schedule does not, an unknown event does", async () => {
  const use = secretJob("${{ secrets.NPM_TOKEN }}");
  for (const on of ["  pull_request:", "  pull_request_target:", "  workflow_run:\n    workflows: [x]", "  some_future_event:", "  create:"]) {
    const r = await doctor({ routes: withWf(wf(on + "\n  workflow_dispatch:", use)) });
    assert.ok(codes(r, "error").includes("ci_secret_on_kiln"), on);
  }
});

test("the token is masked even when it has no known GitHub shape (the redactor, not the shape list)", async () => {
  const odd = "zz-Secret1234567890abcdefXY";
  const r = await doctor({ token: odd, projectYaml: projectYaml({ checks: [odd] }) });
  assert.ok(r.findings.length > 0);
  assert.equal(JSON.stringify(r).includes(odd), false);
});

test("a symlink entry is refused even when the source would hand back its bytes", async () => {
  const src = { async list() { return [{ path: "ci.yml", kind: "symlink" as const }]; }, async read() { return Buffer.from(wf("  push:")); } };
  const r = await doctor({ token: undefined, client: undefined, localWorkflows: src, requireToken: false });
  assert.ok(codes(r, "error").includes("workflows_unreadable"));
  assert.ok(codes(r, "error").includes("check_no_workflow"), "its bytes were not used");
});

test("GET /user: only 200 means a user token (204, 299 and 399 do not)", async () => {
  for (const status of [204, 299, 399]) {
    const r = await doctor({ routes: { ...cleanRoutes(), "/user": json(status) } });
    assert.equal(r.findings.some((f) => f.code === "token_is_user"), false, String(status));
  }
});
