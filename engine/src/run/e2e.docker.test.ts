import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { createClaudeRunner } from "../adapters/agent/index.ts";
import { runCli } from "../cli/commands.ts";
import { containerExec, putHomeFile } from "../evaluate/container.ts";
import { ensureEvalImage } from "../evaluate/image.ts";
import { acceptVerdict, resultLine } from "../evaluate/test-fixtures.ts";
import { runGit } from "../git/index.ts";
import { initBare } from "../git/test-helpers.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture } from "../verify/test-fixture.ts";
import { destroySlot } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { CONTRACT_REVIEWED_EVENT } from "./contract-review.ts";
import { VERDICT_EVENT } from "./evaluate-step.ts";
import { refTip } from "./facts.ts";
import { listQuarantine } from "../store/index.ts";
import { openRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";

// kiln run through the real CLI: the planner, the contract review, the implementer, verify and the evaluator all run, with fakes only
// where a model would answer (fake `claude` in the runner, a fake CLI in the real eval container, the real reviewContract and evaluateHead).
const sh = promisify(execFile);
const KEY = ["sk", "ant", "api03", "CANARY-e2e-docker-0123456789"].join("-");
const AGENT_PATH = "/work/tools/e2e-agent.mjs";
const taskYaml = (n: number): string => `task_id: "ke2e#${n}"\ntype: feature\ntitle: Three steps\nobjective: Do three steps\nacceptance_criteria:\n  - First\n  - Last\nverification:\n  required: [V1]\nreadiness: ready\n`;
const PROJECT = (remote: string): string => `kiln: 1
id: ke2e
repo: { path: /x, remote: ${remote}, base_branch: main }
commands:
  setup: sh tools/noop.sh
  setup_install: make -f Makefile setup-install
  setup_generate: make -f Makefile setup-generate
  start: make -f Makefile start
  healthcheck: make -f Makefile healthcheck
  verify: scripts/verify
workspace:
  ports: { app: 3000 }
  writable_paths: [.cache, coverage, test-results]
  dependency_paths: [node_modules]
agents:
  implement: { runtime: claude, model: claude-sonnet-4-5 }
  evaluate: { runtime: claude, model: claude-opus-4-5 }
  plan: { runtime: claude, model: claude-sonnet-4-5 }
limits: { max_attempts: 3, max_runs: 12, max_infra_retries: 2, stage_timeout_min: 5, run_budget_usd: 1, task_budget_usd: 20 }
knowledge: { index: AGENTS.md }
`;
const APP = `import http from "node:http";\nhttp.createServer((q, r) => r.end("ok")).listen(Number(process.env.PORT), "0.0.0.0");\n`;
const HEALTH = `fetch("http://127.0.0.1:" + process.env.PORT + "/").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));\n`;
// The fake evaluator CLI: it reads the stream line the test put in its HOME and prints it, like `claude -p` would.
const FAKE_CLI = `import { readFileSync } from "node:fs";\nreadFileSync(0, "utf8");\nconsole.log(readFileSync("/home/kiln/fake-result.json", "utf8"));\n`;

let t: TestEnv;
let fixture: Fixture;
let remote: string;
let verifyImage: string;
let evalImage: string;
let slotId: string;
const real: Runtime[] = [];

before(async () => {
  t = await setupTestEnv();
  slotId = t.newSlotId();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  evalImage = await ensureEvalImage({ tag: `kiln-eval-test:${t.id}`, labels: t.labels });
  remote = await initBare(join(t.dir, "remote.git"));
  const makefile = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}\nINSTALL_CMD = true\nGENERATE_CMD = true\nSTART_CMD = node tools/app.mjs\nHEALTHCHECK_CMD = node tools/health.mjs\n`;
  fixture = await buildFixture({
    ".kiln/project.yaml": PROJECT(remote), Makefile: makefile, "tools/noop.sh": "#!/bin/sh\nexit 0\n", "tools/app.mjs": APP, "tools/health.mjs": HEALTH,
    "tools/e2e-agent.mjs": ["100755", readFileSync(new URL("./e2e-agent.mjs", import.meta.url), "utf8")],
  });
  await sh("chmod", ["-R", "a+rX", t.dir, fixture.dir]);
}, { timeout: 40 * 60_000 });

after(async () => {
  for (const r of real) { try { r.close(); } catch { /* closed */ } }
  await destroySlot("ke2e", slotId).catch(() => undefined);
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await docker(["image", "rm", evalImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await fixture?.cleanup();
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));

const verdictFor = (head: string, decision: "accept" | "reject"): unknown => decision === "accept" ? { ...acceptVerdict(head), task_id: "ke2e#1" } : {
  ...acceptVerdict(head), task_id: "ke2e#1", decision: "reject", criteria: { functional: "fail", scope: "pass", tests: "pass", code_quality: "pass" },
  acceptance_criteria: [{ ac_index: 1, status: "fail", evidence: "the page shows nothing" }, { ac_index: 2, status: "pass", evidence: "ok" }],
  findings: [{ criterion: "functional", severity: "major", file: "src/step1.txt", line: null, description: "step 1 is not shown", repro: "open the page" }],
};
type Step = { review: "agree" | "object" | "garbage" } | { verdict: "accept" | "reject" };

/** One `kiln run` through the real CLI. The fake CLI in the real eval container answers the calls, in order, from `script`. */
async function scenario(n: number, script: readonly Step[]) {
  const home = join(t.dir, `kiln-home-${n}`);
  mkdirSync(home, { recursive: true });
  await sh("chmod", ["a+rx", home]);
  writeFileSync(join(t.dir, `task-${n}.yaml`), taskYaml(n));
  const out: string[] = [];
  let calls = 0;
  let rt: Runtime | undefined;
  const code = await runCli(["run", join(t.dir, `task-${n}.yaml`), "--repo", fixture.project.engineGit, "--home", home], { stdout: (s) => void out.push(s), stderr: (s) => void out.push(s) }, {
    env: { ANTHROPIC_API_KEY: KEY }, cwd: t.dir, clock: () => new Date(),
    open: async (o) => {
      const r = await openRuntime({
        ...o, labels: t.labels, image: t.image, verifyImage, slotId,
        evaluatorApi: { ensureEvalImage: async () => evalImage },
        evaluatorForTests: {
          prepareArgv: (argv) => ["node", "/home/kiln/fake.mjs", ...argv.slice(1)],
          execFor: (box) => async (req) => {
            const step = script[calls++];
            if (step === undefined) throw new Error(`the fake CLI was called ${calls} times, the script has ${script.length}`);
            const head = (await refTip(r.deps.git.engineGit, r.deps.cfg.ref)) ?? "";
            const answer = "review" in step
              ? { decision: step.review === "agree" ? "agree" : step.review === "object" ? "object" : "agree", objections: step.review === "agree" ? [] : step.review === "object" ? ["the contract does not say how step 1 is shown"] : ["an agreement with a reason does not fit the schema"] }
              : { ...(verdictFor(head, step.verdict) as object), task_id: `ke2e#${n}` };
            await putHomeFile(box.container, "/home/kiln/fake.mjs", FAKE_CLI);
            await putHomeFile(box.container, "/home/kiln/fake-result.json", resultLine(answer));
            return containerExec(box.container)(req);
          },
        },
      });
      real.push(r);
      r.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: AGENT_PATH });
      // `kiln run` closes the store when it ends; the test reads it afterwards, so the close is deferred to after().
      rt = { deps: r.deps, close: () => undefined };
      return rt;
    },
  });
  assert.equal(calls, script.length, "the fake CLI answered every step of the script and nothing else");
  return { code, text: out.join(""), d: rt!.deps, home };
}

async function noKeyAnywhere(s: Awaited<ReturnType<typeof scenario>>): Promise<void> {
  const log = (await runGit(["log", "-p", "--all"], { gitDir: remote, maxOutputBytes: 8 * 1024 * 1024 })).stdout.toString();
  const seen = [s.text, JSON.stringify(s.d.store.listEvents(s.d.cfg.task.task_id)), log, ...files(s.d.dossier.root).filter((f) => statSync(f).size < 4 * 1024 * 1024).map((f) => readFileSync(f, "utf8"))];
  for (const x of seen) assert.ok(!x.includes(KEY), "the model key shows up nowhere in the output, the events, the branch or the dossier");
  assert.deepEqual(listQuarantine(s.d.store), [], "no slot was quarantined");
}

const reviewed = (d: Runtime["deps"]): string[] => d.store.listEvents(d.cfg.task.task_id).filter((e) => e.type === CONTRACT_REVIEWED_EVENT).map((e) => (e.payload as { decision: string }).decision);

test("kiln run: the contract is objected once then agreed; the head is rejected once then accepted; PR_OPEN; nothing left, no key shown", { timeout: 40 * 60_000 }, async () => {
  const s = await scenario(1, [{ review: "object" }, { review: "agree" }, { verdict: "reject" }, { verdict: "accept" }]);
  assert.equal(s.code, 0, s.text);
  assert.match(s.text, /kiln: done: complete/);
  const task = s.d.store.getTask("ke2e#1")!;
  assert.equal(task.status, "PR_OPEN");
  assert.equal(task.attempts, 1, "one reject cost one attempt");
  assert.deepEqual(reviewed(s.d), ["object", "agree"], "the planner answered the objection and the second contract was agreed");
  const decisions = s.d.store.listEvents("ke2e#1").filter((e) => e.type === VERDICT_EVENT).map((e) => (e.payload as { decision: string }).decision);
  assert.deepEqual(decisions, ["reject", "accept"]);
  const tree = (await runGit(["ls-tree", "-r", "--name-only", "refs/heads/kiln/ke2e-1"], { gitDir: remote })).stdout.toString().split("\n");
  assert.ok(tree.includes("src/step3.txt") && tree.includes("src/fix.txt"), "the fix after the reject is on the remote branch");
  await noKeyAnywhere(s);
});

test("a review answer that does not fit the schema is an infrastructure failure and never an agreement; the next answer decides", { timeout: 40 * 60_000 }, async () => {
  const s = await scenario(2, [{ review: "garbage" }, { review: "agree" }, { verdict: "accept" }]);
  assert.equal(s.code, 0, s.text);
  assert.deepEqual(reviewed(s.d), ["agree"], "the misfit answer produced no review decision at all");
  const infra = s.d.store.listEvents("ke2e#2").filter((e) => e.type === "run.infra");
  assert.equal(infra.length, 1, "counted once as infrastructure");
  assert.equal(s.d.store.getTask("ke2e#2")!.attempts, 0, "and it cost no attempt");
  await noKeyAnywhere(s);
});
