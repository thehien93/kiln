import assert from "node:assert/strict";
import { test } from "node:test";
import { appSetupRunner } from "./app-setup-runner.ts";
import type { AppSetupRunnerBase } from "./app-setup-runner.ts";
import type { AppResult, AppStartOptions } from "./app.ts";
import { EvaluateFailure } from "./errors.ts";

const base = { writablePaths: ["out"], slot: {}, project: {} } as unknown as AppSetupRunnerBase;
const SEQ = [["pnpm", "install"], ["make", "generate"], ["node", "app.js"], ["node", "health.js"]] as const;
const okApp = (stop: () => Promise<boolean>): AppResult => ({ ok: true, app: { origin: "http://kiln-app:1", verifyId: "v", healthchecks: 1, stop } });
const failed = (over: Partial<Extract<AppResult, { ok: false }>["failure"]> = {}): AppResult => ({ ok: false, failure: { stage: "start", outcome: "failed", reason: "r", logTail: "BOOM", verifyId: "v", cleanupFailed: false, ...over } });

test("exactly four commands, in order, at the given sha: they reach the app start as setup, generate, start, healthcheck", async () => {
  const seen: AppStartOptions[] = [];
  const stops: string[] = [];
  const run = appSetupRunner(base, async (o) => { seen.push(o); return okApp(async () => { stops.push("stopped"); return true; }); });
  assert.deepEqual(await run({ sha: "a".repeat(40), commands: SEQ }), { passed: true, logTail: "" });
  assert.equal(seen[0]!.sha, "a".repeat(40));
  assert.deepEqual(seen[0]!.commands, { setupInstall: "pnpm install", setupGenerate: "make generate", start: "node app.js", healthcheck: "node health.js" });
  assert.deepEqual(seen[0]!.writablePaths, ["out"]);
  assert.deepEqual(stops, ["stopped"], "the app is stopped before the runner returns");
});

test("any other number of commands is refused before anything starts", async () => {
  let started = 0;
  const run = appSetupRunner(base, async () => { started += 1; return okApp(async () => true); });
  for (const commands of [[], SEQ.slice(0, 1), SEQ.slice(0, 3), [...SEQ, ["extra"]]]) {
    await assert.rejects(run({ sha: "a".repeat(40), commands }), RangeError);
  }
  assert.equal(started, 0);
});

test("an app that did not start is `passed: false` with its log tail; one that left resources behind, or cannot be stopped, is an infra failure", async () => {
  assert.deepEqual(await appSetupRunner(base, async () => failed())({ sha: "a".repeat(40), commands: SEQ }), { passed: false, logTail: "BOOM" });
  const left = await appSetupRunner(base, async () => failed({ cleanupFailed: true }))({ sha: "a".repeat(40), commands: SEQ }).catch((e: unknown) => e);
  assert.ok(left instanceof EvaluateFailure && left.class === "infra" && left.cleanupFailed === true, String(left));
  const stuck = await appSetupRunner(base, async () => okApp(async () => false))({ sha: "a".repeat(40), commands: SEQ }).catch((e: unknown) => e);
  assert.ok(stuck instanceof EvaluateFailure && stuck.class === "infra" && stuck.cleanupFailed === true, String(stuck));
});

test("a throw of the app start (docker failed) is not swallowed into a pass or a fail", async () => {
  const boom = new EvaluateFailure("docker_failed", "docker went away");
  await assert.rejects(appSetupRunner(base, async () => { throw boom; })({ sha: "a".repeat(40), commands: SEQ }), (e) => e === boom);
});
