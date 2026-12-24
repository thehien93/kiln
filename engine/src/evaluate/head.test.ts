import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture } from "../verify/test-fixture.ts";
import { openSlot } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { loadEvaluatorKit } from "./config.ts";
import { EvaluateFailure } from "./errors.ts";
import type { EvalBox } from "./container.ts";
import type { AppResult } from "./app.ts";
import type { EvaluatorRunInput, EvaluatorRunOutput } from "./evaluator.ts";
import { settleRun } from "./evaluator.ts";
import { SHA, TASK, acceptVerdict, resultLine } from "./test-fixtures.ts";
import { startEvalApp } from "./app.ts";
import { removeEvalBox } from "./container.ts";
import { evaluateHead } from "./head.ts";
import type { EvaluateHeadInput } from "./head.ts";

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


// A docker that keeps state in a directory: containers in c/, volumes in v/. `rm` and `volume rm` act on it like the real
// ones (a missing name is "No such ..."), and a file `fail-<name>` makes the removal of that name fail.
const STATEFUL = (dir: string): string => `#!/bin/sh
D=${dir}
echo "$@" >> $D/calls.txt
case "$1" in
  rm) k=c; n=$4;;
  volume) k=v; n=$4;;
  *) exit 1;;
esac
if [ -e "$D/fail-$n" ]; then echo "removal refused" >&2; exit 1; fi
if [ -e "$D/$k/$n" ]; then rm "$D/$k/$n"; exit 0; fi
echo "Error: No such $([ $k = c ] && echo container || echo volume): $n" >&2
exit 1
`;
const BOX = "kiln.w1.s1.eval";
const VOL = "kiln.w1.s1.eval-work";

type World = { dir: string; slot: Slot; state: () => Promise<string[]>; calls: () => Promise<string[]>; put: (kind: "c" | "v", name: string) => Promise<void>; refuse: (name: string) => Promise<void>; events: string[] };
let worlds = 0;
async function world(): Promise<World> {
  const dir = join(fx.dir, `world${worlds++}`);
  await mkdir(join(dir, "c"), { recursive: true });
  await mkdir(join(dir, "v"));
  const bin = join(dir, "docker");
  await writeFile(bin, STATEFUL(dir));
  await chmod(bin, 0o755);
  const w: World = {
    dir, slot: { ...openSlot("w1", "s1", { bin }), graderPorts: { app: 18081 } }, events: [],
    state: async () => [...(await readdir(join(dir, "c"))).map((n) => `container ${n}`), ...(await readdir(join(dir, "v"))).map((n) => `volume ${n}`)].sort(),
    calls: async () => (await readFile(join(dir, "calls.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean),
    put: async (kind, name) => { await writeFile(join(dir, kind, name), ""); },
    refuse: async (name) => { await writeFile(join(dir, `fail-${name}`), ""); },
  };
  return w;
}

const boxOf = (w: World): EvalBox => ({ container: { name: BOX, secrets: [] }, volume: VOL, slot: w.slot });
const fakeApp = (w: World, stops = true): AppResult => ({
  ok: true, app: { origin: "http://kiln-app:18081", verifyId: "v1", healthchecks: 2, stop: async () => { w.events.push(`stop-app after ${(await w.calls()).length} docker calls`); return stops; } },
});
/** A runEvaluator that makes the box the way startEvalBox does, then does `then`. */
const evaluator = (w: World, then: () => Promise<EvaluatorRunOutput>) => async (_: EvaluatorRunInput): Promise<EvaluatorRunOutput> => {
  await w.put("v", VOL);
  await w.put("c", BOX);
  return await then();
};
const accept = (w: World, over: Partial<EvaluatorRunOutput> = {}) => async (): Promise<EvaluatorRunOutput> => ({ verdict: acceptVerdict(headSha), costUsd: 0.3, box: boxOf(w), ...over });
const run = (w: World, forTests: NonNullable<EvaluateHeadInput["forTests"]>): Promise<Awaited<ReturnType<typeof evaluateHead>>> =>
  evaluateHead(input({ slot: w.slot, forTests: { startApp: async () => fakeApp(w), ...forTests } }));

test("a verdict: the eval container and its volume are gone before the app is stopped, and nothing is left", async () => {
  const w = await world();
  const r = await run(w, { runEvaluator: evaluator(w, accept(w)) });
  assert.equal(r.kind, "verdict");
  if (r.kind !== "verdict") return;
  assert.deepEqual([r.cleanupFailed, r.costUsd, r.healthchecks], [false, 0.3, 2]);
  assert.deepEqual(await w.state(), []);
  const calls = await w.calls();
  assert.deepEqual(calls.slice(-2), [`rm -f --volumes ${BOX}`, `volume rm --force ${VOL}`], "the container with the key first, then its volume");
  assert.deepEqual(w.events, ["stop-app after 4 docker calls"], "the app is stopped after both removals (two before the start, two after the run)");
});

test("every path after the box exists leaves no container and no volume: a reject, a timeout, an unexpected error, a box that did not start", async () => {
  const paths: [string, () => Promise<EvaluatorRunOutput>][] = [
    ["reject", async () => { throw new EvaluateFailure("checkout_changed", "the evaluator changed its checkout", 0.4); }],
    ["timeout", async () => { throw new EvaluateFailure("timed_out", "over its time limit"); }],
    ["unexpected", async () => { throw new TypeError("a bug"); }],
    ["box did not start", async () => { throw new EvaluateFailure("docker_failed", "the eval container could not be started"); }],
  ];
  for (const [name, then] of paths) {
    const w = await world();
    const e = await failure(run(w, { runEvaluator: evaluator(w, then) }).catch((x) => { throw x instanceof TypeError ? new EvaluateFailure("docker_failed", "TypeError passed through") : x; }));
    assert.deepEqual(await w.state(), [], name);
    assert.equal(w.events.length, 1, `${name}: the app was stopped`);
    assert.notEqual(e.cleanupFailed, true, name);
    if (name === "reject") assert.deepEqual([e.code, e.class, e.costUsd], ["checkout_changed", "policy", 0.4], "the cost of the paid run survives the teardown");
  }
});

test("an eval box left by an earlier run is removed BEFORE the app starts, and the app is not started when it cannot be removed", async () => {
  const w = await world();
  await w.put("c", BOX);
  await w.put("v", VOL);
  let seen: string[] | undefined;
  await run(w, { startApp: async () => { seen = await w.state(); return fakeApp(w); }, runEvaluator: evaluator(w, accept(w)) });
  assert.deepEqual(seen, [], "at the start of the app no box of the earlier run exists");
  const stuck = await world();
  await stuck.put("c", BOX);
  await stuck.refuse(BOX);
  let started = false;
  const e = await failure(run(stuck, { startApp: async () => { started = true; return fakeApp(stuck); } }));
  assert.deepEqual([e.code, e.class, e.cleanupFailed, started], ["docker_failed", "infra", true, false]);
});

test("a box that cannot be removed is reported, on the verdict and on the failure; the other removals still run", async () => {
  const w = await world();
  const ok = await run(w, { runEvaluator: evaluator(w, async () => { await w.refuse(BOX); return await accept(w)(); }) });
  assert.equal(ok.kind === "verdict" && ok.cleanupFailed, true);
  assert.deepEqual(await w.state(), [`container ${BOX}`], "only the one that refused is left: the volume and the app went");
  assert.equal(w.events.length, 1);
  const w2 = await world();
  const e = await failure(run(w2, { runEvaluator: evaluator(w2, async () => { await w2.refuse(VOL); throw new EvaluateFailure("stalled", "silent"); }) }));
  assert.deepEqual([e.code, e.cleanupFailed], ["stalled", true]);
});

test("an app that cannot be stopped is reported; a throw while removing the host files after a paid verdict keeps the verdict and the cost", async () => {
  const w = await world();
  const stuck = await run(w, { startApp: async () => fakeApp(w, false), runEvaluator: evaluator(w, accept(w)) });
  assert.equal(stuck.kind === "verdict" && stuck.cleanupFailed, true);
  const w2 = await world();
  const r = await run(w2, { runEvaluator: evaluator(w2, accept(w2)), removeBoxFiles: async () => { throw new Error("EBUSY"); } });
  assert.equal(r.kind, "verdict");
  if (r.kind !== "verdict") return;
  assert.deepEqual([r.cleanupFailed, r.costUsd, r.verdict.decision], [true, 0.3, "accept"]);
  assert.deepEqual(await w2.state(), []);
});

test("an app that did not start is data, not a throw: no evaluator runs, no box is made, and its cleanupFailed is kept", async () => {
  const w = await world();
  let ran = false;
  const failed: AppResult = { ok: false, failure: { stage: "start", outcome: "failed", reason: "r", logTail: "t", verifyId: "v1", cleanupFailed: true } };
  const r = await run(w, { startApp: async () => failed, runEvaluator: async () => { ran = true; throw new Error("must not run"); } });
  assert.deepEqual(r, { kind: "app_failed", failure: failed.failure });
  assert.equal(ran, false);
  assert.deepEqual(await w.state(), []);
  assert.deepEqual(await w.calls(), [`rm -f --volumes ${BOX}`, `volume rm --force ${VOL}`], "only the sweep of an earlier box ran");
});

test("a failure after the paid run keeps the cost the CLI reported: a refused checkout and an invalid verdict", async () => {
  const task = TASK;
  const i = { task, headSha: SHA, evaluator: { runtime: "claude", model: "claude-opus-4-1" } };
  const box = { container: { name: "x", secrets: [] }, volume: "v", slot } as EvalBox;
  const changed = await failure(settleRun(i, { verdictText: resultLine(acceptVerdict()), costUsd: 0.7 }, async () => { throw new EvaluateFailure("checkout_changed", "changed"); }, (t) => t));
  assert.deepEqual([changed.code, changed.costUsd], ["checkout_changed", 0.7]);
  const invalid = await failure(settleRun(i, { verdictText: "{}", costUsd: 0.9 }, async () => ({ box }), (t) => t));
  assert.deepEqual([invalid.code, invalid.costUsd], ["verdict_invalid", 0.9]);
  const free = await settleRun(i, { verdictText: JSON.stringify(acceptVerdict()) }, async () => ({ box }), (t) => t);
  assert.equal(free.costUsd, undefined);
});

test("when docker fails while the app starts, the failure is infra (never a verdict, never config), and no eval container is made", async () => {
  const e = await failure(startEvalApp({ ...input().app, slot, project: fx.project, sha: headSha }));
  assert.equal(e.code, "docker_failed");
  assert.equal(e.class, "infra");
  assert.ok((await calls()).every((l) => !l.includes(".eval")));
});

test("a docker removal that hangs is a failed removal: the sweep before the app stops the evaluation, and a teardown reports it", async () => {
  const hang = async (): Promise<World> => {
    const w = await world();
    await writeFile(join(w.dir, "docker"), `#!/bin/sh\necho "$@" >> ${w.dir}/calls.txt\nexec sleep 30\n`);
    return w;
  };
  const w = await hang();
  assert.equal(await removeEvalBox(w.slot, 300), false, "no answer means not gone");
  let started = false;
  const e = await failure(run(w, { dockerCallMs: 300, startApp: async () => { started = true; return fakeApp(w); } }));
  assert.deepEqual([e.code, e.cleanupFailed, started], ["docker_failed", true, false]);
  // At the end: the sweep answered (a normal docker), then the removals of the teardown hang.
  const w2 = await world();
  const good = await readFile(join(w2.dir, "docker"), "utf8");
  const r = await run(w2, {
    dockerCallMs: 300,
    runEvaluator: evaluator(w2, async () => {
      await writeFile(join(w2.dir, "docker"), `#!/bin/sh\nexec sleep 30\n`);
      return await accept(w2)();
    }),
  });
  assert.equal(r.kind === "verdict" && r.cleanupFailed, true);
  await writeFile(join(w2.dir, "docker"), good);
});

test("an app whose stop throws is a failed cleanup, reported on the verdict and on a failure", async () => {
  const w = await world();
  const thrower: AppResult = { ok: true, app: { origin: "http://kiln-app:18081", verifyId: "v1", healthchecks: 1, stop: async () => { throw new Error("docker went away"); } } };
  const r = await run(w, { startApp: async () => thrower, runEvaluator: evaluator(w, accept(w)) });
  assert.equal(r.kind === "verdict" && r.cleanupFailed, true);
  const w2 = await world();
  const e = await failure(run(w2, { startApp: async () => thrower, runEvaluator: evaluator(w2, async () => { throw new EvaluateFailure("stalled", "silent"); }) }));
  assert.deepEqual([e.code, e.cleanupFailed], ["stalled", true]);
});
