import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture } from "../verify/test-fixture.ts";
import { openSlot } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { loadEvaluatorKit } from "./config.ts";
import { EvaluateFailure } from "./errors.ts";
import { evaluateHead } from "./head.ts";
import type { EvaluateHeadInput } from "./head.ts";
import { TASK } from "./test-fixtures.ts";

let fx: Fixture;
let baseSha: string;
let headSha: string;
let bigSha: string;
let slot: Slot;
let logBin: string;
const calls = async (): Promise<string[]> => (await readFile(join(fx.dir, "calls.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean);

before(async () => {
  fx = await buildFixture();
  baseSha = fx.sha;
  headSha = await fx.commit({ "src/a.txt": "one\n" });
  bigSha = await fx.commit({ "src/big.txt": `${"x".repeat(9 * 1024 * 1024)}\n` });
  logBin = join(fx.dir, "docker-log");
  await writeFile(logBin, `#!/bin/sh\necho "$@" >> ${fx.dir}/calls.txt\nexit 1\n`);
  await chmod(logBin, 0o755);
  slot = { ...openSlot("p1", "s1", { bin: logBin }), graderPorts: { app: 18081 } };
});
after(async () => { await fx.cleanup(); });

const COMMANDS = { setupInstall: "sh scripts/inst.sh", setupGenerate: "sh scripts/gen.sh", start: "node scripts/app.mjs", healthcheck: "node scripts/health.mjs" };

function input(over: Partial<EvaluateHeadInput> = {}): EvaluateHeadInput {
  return {
    project: fx.project, slot, image: "kiln-eval:none", baseBranch: "main", baseSha, headSha, task: TASK,
    evaluator: { runtime: "claude", model: "claude-opus-4-1" }, implementers: [{ runtime: "claude", model: "claude-sonnet-4-5" }], kit: loadEvaluatorKit(),
    app: { commands: COMMANDS, writablePaths: ["test-results"], image: "kiln-verify:none" },
    brief: { runId: "r-0001", attempt: 1, contractMd: "# Contract", verify: { passed: true, tiers: [{ tier: "V1", status: "pass" }] }, skill: { path: "kit/skills/evaluate/SKILL.md", text: "You are the evaluator." } },
    systemPrompt: "BASE", apiKey: "k", budgetUsd: 1, timeoutMs: 1000, stallMs: 1000, ...over,
  };
}
const failure = async (p: Promise<unknown>): Promise<EvaluateFailure> => {
  try { await p; } catch (e) { assert.ok(e instanceof EvaluateFailure, String(e)); return e; }
  return assert.fail("expected a failure");
};

test("the same model as an implementer is BLOCKED (policy) before git, a brief or any container: the docker call log is empty", async () => {
  const e = await failure(evaluateHead(input({ implementers: [{ runtime: "claude", model: "claude-opus-4-1" }] })));
  assert.equal(e.code, "evaluator_same_as_implementer");
  assert.equal(e.class, "policy");
  assert.deepEqual(await calls(), []);
});

test("no implement run to compare with is refused, never passed", async () => {
  assert.equal((await failure(evaluateHead(input({ implementers: [] })))).code, "evaluator_model_unknown");
  assert.deepEqual(await calls(), []);
});

test("a diff over 8 MiB is refused (policy), never shortened, before any container", async () => {
  const e = await failure(evaluateHead(input({ headSha: bigSha })));
  assert.equal(e.code, "diff_refused");
  assert.equal(e.class, "policy");
  assert.deepEqual(await calls(), []);
});

test("a brief whose required part does not fit is BLOCKED (policy) before any container", async () => {
  const e = await failure(evaluateHead(input({ brief: { ...input().brief, budgetTokens: 1 } })));
  assert.equal(e.code, "brief_over_budget");
  assert.equal(e.class, "policy");
  assert.deepEqual(await calls(), []);
});

test("a slot without an app port, and a missing start or healthcheck, are config errors before docker is called", async () => {
  const noPort = { ...slot, graderPorts: {} };
  assert.equal((await failure(evaluateHead(input({ slot: noPort })))).code, "app_not_configured");
  for (const command of ["start", "healthcheck", "setupGenerate"] as const) {
    const e = await failure(evaluateHead(input({ app: { ...input().app, commands: { ...COMMANDS, [command]: "" } } })));
    assert.equal(e.code, "app_not_configured", command);
    assert.equal(e.class, "config", command);
  }
  assert.deepEqual(await calls(), []);
});

test("when docker fails at the app, the result is infra, and the eval container was never created: no paid step is reachable", async () => {
  const e = await failure(evaluateHead(input()));
  assert.equal(e.code, "docker_failed");
  assert.equal(e.class, "infra");
  const log = await calls();
  assert.ok(log.length > 0, "the app start did reach docker");
  assert.ok(log.every((l) => !l.includes(".eval")), `no eval container: ${log.join(" | ")}`);
  assert.ok(log.every((l) => !l.includes("kiln-eval:none")), "the eval image was never used");
});
