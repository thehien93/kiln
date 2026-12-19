import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadVerifyResult } from "../contract/index.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { openSlot } from "../workspace/index.ts";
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

test("a commit missing from engine.git is an input error, not a fail", async () => {
  await assert.rejects(verifyHead(opts({ sha: "b".repeat(40) })), VerifyInputError);
});

test("docker that is missing or dead is an infrastructure error (thrown), never a failed result", async () => {
  for (const bin of ["/nonexistent/docker", logBin]) {
    const p = verifyHead(opts({ slot: openSlot("p1", "s1", { bin }) }));
    await assert.rejects(p, (e: unknown) => e instanceof VerifyInfraError && e.code === "VERIFY_INFRA" && e.step.length > 0 && e.verifyId.length > 3, bin);
  }
});
