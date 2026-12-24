import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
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
import { VERDICT_EVENT } from "./evaluate-step.ts";
import { refTip } from "./facts.ts";
import { quarantineFile } from "./slot-quarantine.ts";
import { openRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";

// kiln run through the real CLI: the planner, the contract review, the implementer, verify and the evaluator all run, with fakes only
// where a model would answer (fake `claude` in the runner, a fake CLI in the real eval container, a reviewer that agrees).
const sh = promisify(execFile);
const KEY = ["sk", "ant", "api03", "CANARY-e2e-docker-0123456789"].join("-");
const AGENT_PATH = "/work/tools/e2e-agent.mjs";
const TASK = `task_id: "ke2e#1"\ntype: feature\ntitle: Three steps\nobjective: Do three steps\nacceptance_criteria:\n  - First\n  - Last\nverification:\n  required: [V1]\nreadiness: ready\n`;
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
let home: string;
let rt: Runtime | undefined;
let real: Runtime | undefined;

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
  writeFileSync(join(t.dir, "task.yaml"), TASK);
  home = join(t.dir, "kiln-home");
  mkdirSync(home, { recursive: true });
  await sh("chmod", ["a+rx", home]);
}, { timeout: 40 * 60_000 });

after(async () => {
  try { real?.close(); } catch { /* closed */ }
  await destroySlot("ke2e", slotId).catch(() => undefined);
  await docker(["image", "rm", verifyImage]).catch(() => undefined);
  await docker(["image", "rm", evalImage]).catch(() => undefined);
  await fixture?.cleanup();
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));

test("kiln run: plan, contract review, implement, verify, evaluate (reject), implement, verify, evaluate (accept), PR_OPEN; nothing left, no key shown", { timeout: 40 * 60_000 }, async () => {
  let evals = 0;
  const reviews: string[] = [];
  const out: string[] = [];
  const reject = (head: string): unknown => ({
    ...acceptVerdict(head), task_id: "ke2e#1", decision: "reject", criteria: { functional: "fail", scope: "pass", tests: "pass", code_quality: "pass" },
    acceptance_criteria: [{ ac_index: 1, status: "fail", evidence: "the page shows nothing" }, { ac_index: 2, status: "pass", evidence: "ok" }],
    findings: [{ criterion: "functional", severity: "major", file: "src/step1.txt", line: null, description: "step 1 is not shown", repro: "open the page" }],
  });
  const code = await runCli(["run", join(t.dir, "task.yaml"), "--repo", fixture.project.engineGit, "--home", home], { stdout: (s) => void out.push(s), stderr: (s) => void out.push(s) }, {
    env: { ANTHROPIC_API_KEY: KEY }, cwd: t.dir, clock: () => new Date(),
    open: async (o) => {
      real = await openRuntime({
        ...o, labels: t.labels, image: t.image, verifyImage, slotId,
        evaluatorApi: {
          ensureEvalImage: async () => evalImage,
          reviewContract: async (i) => { reviews.push(i.contractMd); return { decision: "agree", objections: [], costUsd: 0.01, cleanupFailed: false }; },
        },
        evaluatorForTests: {
          prepareArgv: (argv) => ["node", "/home/kiln/fake.mjs", ...argv.slice(1)],
          execFor: (box) => async (req) => {
            const head = (await refTip(rt!.deps.git.engineGit, rt!.deps.cfg.ref))!;
            evals += 1;
            await putHomeFile(box.container, "/home/kiln/fake.mjs", FAKE_CLI);
            await putHomeFile(box.container, "/home/kiln/fake-result.json", resultLine(evals === 1 ? reject(head) : { ...acceptVerdict(head), task_id: "ke2e#1" }));
            return containerExec(box.container)(req);
          },
        },
      });
      real.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: AGENT_PATH });
      // `kiln run` closes the store when it ends; the test reads it afterwards, so the close is deferred to after().
      rt = { deps: real.deps, close: () => undefined };
      return rt;
    },
  });
  const text = out.join("");
  assert.equal(code, 0, text);
  assert.match(text, /kiln: done: complete/);
  const d = rt!.deps;
  const task = d.store.getTask("ke2e#1")!;
  assert.equal(task.status, "PR_OPEN");
  assert.equal(task.attempts, 1, "one reject cost one attempt");
  assert.equal(reviews.length, 1, "the contract was reviewed once, before it was frozen");
  const events = d.store.listEvents("ke2e#1");
  assert.deepEqual(events.filter((e) => e.type === VERDICT_EVENT).map((e) => (e.payload as { decision: string }).decision), ["reject", "accept"]);
  const ref = "refs/heads/kiln/ke2e-1";
  const tree = (await runGit(["ls-tree", "-r", "--name-only", ref], { gitDir: remote })).stdout.toString().split("\n");
  assert.ok(tree.includes("src/step3.txt") && tree.includes("src/fix.txt"), "the fix after the reject is on the remote branch");
  assert.ok(!existsSync(quarantineFile(home, "ke2e", slotId)), "no slot was quarantined");

  const log = (await runGit(["log", "-p", "--all"], { gitDir: remote, maxOutputBytes: 8 * 1024 * 1024 })).stdout.toString();
  const seen = [text, JSON.stringify(events), log, ...files(d.dossier.root).filter((f) => statSync(f).size < 4 * 1024 * 1024).map((f) => readFileSync(f, "utf8"))];
  for (const s of seen) assert.ok(!s.includes(KEY), "the model key shows up nowhere in the output, the events, the branch or the dossier");
});
