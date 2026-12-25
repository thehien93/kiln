import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadVerifyResult } from "../contract/index.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { openSlot } from "../workspace/index.ts";
import { MAX_DOCKER_TIMEOUT_MS } from "../workspace/docker-cli.ts";
import { VerifyInfraError, VerifyInputError } from "./errors.ts";
import { verifyHead } from "./run.ts";
import type { VerifyOptions } from "./run.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture } from "./test-fixture.ts";

let fx: Fixture;
let logBin: string;
const calls = async (): Promise<string[]> => (await readFile(join(fx.dir, "calls.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean);

before(async () => {
  fx = await buildFixture();
  logBin = join(fx.dir, "docker-log");
  await writeFile(logBin, `#!/bin/sh\necho "$@" >> ${fx.dir}/calls.txt\nexit 1\n`);
  await chmod(logBin, 0o755);
});
after(async () => { await fx.cleanup(); });

function opts(over: Partial<VerifyOptions> = {}): VerifyOptions {
  return {
    slot: openSlot("p1", "s1", { bin: logBin }), project: fx.project, sha: fx.sha, image: "img:none",
    commands: { setupInstall: "true", verify: "scripts/verify" }, writablePaths: ["test-results"], ...over,
  };
}

test("bad arguments are refused before docker is called", async () => {
  const cases: Array<[string, Partial<VerifyOptions>, RegExp?]> = [
    ["sha", { sha: "main" }],
    ["verify command", { commands: { setupInstall: "true", verify: "sh -c 'x'" } }],
    ["install command", { commands: { setupInstall: "", verify: "scripts/verify" } }],
    ["writable path", { writablePaths: ["../x"] }],
    ["overlap", { writablePaths: ["a", "a/b"] }],
    ["dependency overlap", { dependencyPaths: ["a", "a/b"] }],
    ["dependency path inside a writable path", { writablePaths: ["build"], dependencyPaths: ["build/node_modules"] }],
    ["dependency path that is a writable path", { writablePaths: ["x"], dependencyPaths: ["x"] }],
    ["id", { verifyId: "A B" }],
    ["timeout", { verifyTimeoutMs: 5 }],
    ["timeout above a day", { installTimeoutMs: 24 * 60 * 60_000 + 1 }],
    ["limits", { limits: { memory: "0" } }],
  ];
  for (const [what, over] of cases) await assert.rejects(verifyHead(opts(over)), (e: unknown) => e instanceof Error && !(e instanceof VerifyInfraError), what);
  await assert.rejects(verifyHead(opts({ writablePaths: ["/abs"] })), VerifyInputError);
  assert.deepEqual(await calls(), []);
});

test("every verify time limit shares the maximum of a docker call: the maximum is accepted, one over is refused before docker", async () => {
  for (const key of ["installTimeoutMs", "rebuildTimeoutMs", "verifyTimeoutMs"] as const) {
    await assert.rejects(verifyHead(opts({ [key]: MAX_DOCKER_TIMEOUT_MS + 1 })), (e: unknown) => e instanceof VerifyInputError && /must be an integer between 1000 and 7200000/.test(e.message), key);
    assert.deepEqual(await calls(), [], `${key}: no docker call for a refused limit`);
    const e = await verifyHead(opts({ [key]: MAX_DOCKER_TIMEOUT_MS })).then(() => undefined, (x: unknown) => x);
    assert.ok(!(e instanceof VerifyInputError && /must be an integer between/.test(e.message)), `${key}: the maximum is accepted`);
    await writeFile(join(fx.dir, "calls.txt"), "");
  }
});

test("a hostile tree is a failed verdict at stage export, with a result the brief can use, and no container is touched", async () => {
  const sha = await commitFiles(fx.project.engineGit, { ".git": { config: "x" }, a: "b" }, { branch: "evil", date: "2026-04-01T00:00:00Z" });
  const r = await verifyHead(opts({ sha }));
  assert.equal(r.outcome, "failed");
  assert.equal(r.passed, false);
  assert.equal(r.stage, "export");
  assert.equal(r.evidence.state, "not_collected");
  assert.equal(loadVerifyResult(JSON.stringify(r.briefResult)).passed, false);
  assert.deepEqual(await calls(), []);
});

test("a guardrail link bound through a path that the engine empties (a middle link, a parent) is refused at export, for writable_paths and for dependency_paths", async () => {
  const sha = await fx.commit({ ".eslintrc.json": ["120000", "w/cfg/.eslintrc.json"], "w/cfg": ["120000", "../real"], "real/.eslintrc.json": "{}\n" });
  const w = await verifyHead(opts({ sha, writablePaths: ["w"] }));
  assert.equal(w.outcome, "failed");
  assert.equal(w.stage, "export");
  assert.match(w.reason, /the guardrail symlink ".eslintrc.json" is bound through a path that is, or is above, writable path "w"/);
  const d = await verifyHead(opts({ sha, dependencyPaths: ["w"] }));
  assert.equal(d.stage, "export");
  assert.match(d.reason, /bound through a path that is, or is above, dependency path "w"/);
  const above = await fx.commit({ ".eslintrc.json": ["120000", "ws/.eslintrc.json"], ws: ["120000", "real"], "real/.eslintrc.json": "{}\n" });
  const a = await verifyHead(opts({ sha: above, writablePaths: ["ws/out"] }));
  assert.equal(a.stage, "export");
  assert.match(a.reason, /bound through a path that is, or is above, writable path "ws\/out"/);
  assert.deepEqual(await calls(), [], "no container before the refusal");
  const fine = await fx.commit({ ".eslintrc.json": ["120000", "cfg/.eslintrc.json"], cfg: ["120000", "real"], "real/.eslintrc.json": "{}\n" });
  await assert.rejects(verifyHead(opts({ sha: fine, writablePaths: ["w"] })), VerifyInfraError, "positive control: the same chain outside those paths passes the export and reaches docker (the fake one fails)");
});

test("B3/GL18: what the engine did on its own authority stands first in the reason and is in `notes`, also when the run fails at export; the free text is what gets cut at 300", async () => {
  const names = Array.from({ length: 25 }, (_, i) => `.claude/out${String(i).padStart(2, "0")}.md`);
  const sha = await fx.commit({ ...Object.fromEntries(names.map((n) => [n, ["120000", "/opt/shared/x"] as [string, string]])), "w/cfg": ["120000", "../real"], ".eslintrc.json": ["120000", "w/cfg/.eslintrc.json"], "real/.eslintrc.json": "{}\n" });
  const r = await verifyHead(opts({ sha, writablePaths: ["w"] }));
  assert.equal(r.stage, "export");
  assert.equal(r.notes?.length, 21, "20 lines and one that counts the rest");
  assert.equal(r.notes?.[20], "and 5 more");
  assert.match(r.notes![0]!, /^graded as absent: "\.claude\/out00\.md" -> "\/opt\/shared\/x"$/);
  assert.ok(r.reason.startsWith(`${r.notes![0]}; ${r.notes![1]} and 23 more | `), r.reason);
  assert.ok(r.reason.slice(0, 300).includes("and 23 more"), "the first 300 characters (what the run record keeps) hold the whole note section");
  assert.match(r.reason.slice(0, 300), /\| the guardrail symlink|\| /);
  assert.match(r.briefResult!.tiers[0]!.summary!, /^graded as absent: .* and 23 more \| /);
});

test("a symlink target that is not UTF-8 or is over 4096 bytes is a failed verdict at export (policy), never an infrastructure error", async () => {
  for (const bytes of [Buffer.from([0x66, 0xff]), Buffer.alloc(4097, "a")]) {
    const r = await verifyHead(opts({ sha: fx.commitLinks({ "zz-link": bytes }) }));
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "export");
    assert.match(r.reason, /symlink target/);
  }
});

test("a commit missing from engine.git is an input error, not a fail", async () => {
  await assert.rejects(verifyHead(opts({ sha: "b".repeat(40) })), VerifyInputError);
});

test("docker that is missing or dead is an infrastructure error (thrown), never a failed result", async () => {
  for (const bin of ["/nonexistent/docker", logBin]) {
    const p = verifyHead(opts({ slot: openSlot("p1", "s1", { bin }) }));
    await assert.rejects(p, (e: unknown) => e instanceof VerifyInfraError && e.code === "VERIFY_INFRA" && e.step.length > 0 && e.verifyId.length > 3, bin);
  }
});
