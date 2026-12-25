// The acceptance test of `kiln start` (#155): the real process, the real intake, loop, slot pool, verify, evaluation and Finalize, with only the
// outer edge fake: GitHub and the model behind `fetch` (fake-net.ts) and the agent CLI inside the runner (a script that writes five files). The
// branch is pushed to a local bare repository, and the fake GitHub reads the head of its branches from there.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { initBare } from "../git/test-helpers.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { readNet } from "./fake-net.ts";
import { PROJECT, lines, rig, start, status, wait } from "./process-kit.ts";
import type { Rig } from "./process-kit.ts";

const sh = promisify(execFile);
const read = (name: string): string => readFileSync(new URL(`../../test/acceptance/${name}`, import.meta.url), "utf8");
const PLAN = {
  task_id: "site#1", definition_of_done: "Five files exist.",
  steps: [1, 2, 3, 4, 5].map((i) => ({ id: `plan#${i}`, title: `Step ${i}`, description: `Write src/step${i}.txt` })),
  ac_map: [{ ac_index: 1, verification: "src/step1.txt exists", step_ids: ["plan#1"] }, { ac_index: 2, verification: "src/step5.txt exists", step_ids: ["plan#5"] }],
};
const YAML = PROJECT.replace(/^commands:.*$/m, `commands: { setup: make -f Makefile setup, setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make -f Makefile start, healthcheck: make -f Makefile healthcheck, verify: scripts/verify }`)
  .replace(/^workspace:.*$/m, "workspace: { ports: { app: 3000 }, writable_paths: [.cache, coverage, test-results], dependency_paths: [node_modules] }")
  .concat("knowledge: { index: AGENTS.md }\n");

/** The fake GitHub rewrites its state file while the engine runs: a read in the middle of a write is not a state. */
const pullsOf = (): NonNullable<ReturnType<typeof readNet>["pulls"]> => { try { return readNet(r.net).pulls ?? []; } catch { return []; } };

let t: TestEnv;
let verifyImage: string;
let r: Rig;
let remote: string;

before(async () => {
  t = await setupTestEnv();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  remote = await initBare(join(t.dir, "remote.git"));
  r = await rig([1], {}, YAML, { "tools/agent.mjs": ["100755", read("done-agent.mjs")], "tools/agent-lib.mjs": read("agent-lib.mjs"), "tools/probe.json": "{}" });
  const planFile = join(r.net, "plan.json");
  writeFileSync(planFile, JSON.stringify(PLAN));
  r.scenario.docker = { labels: t.labels, image: t.image, verifyImage, planFile, remote, agentBinary: "/work/tools/agent.mjs" };
  // The runner's user must read the mirror under the home of the engine.
  await sh("mkdir", ["-p", r.home]);
  await sh("chmod", ["-R", "a+rX", dirname(r.home), remote]);
}, { timeout: 30 * 60_000 });

after(async () => {
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await r?.cleanup();
  await t?.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
}, { timeout: 5 * 60_000 });

test("a ticket of a trusted person goes through intake, a slot of the pool, the agent, verify and evaluation to one draft PR with the right head; SIGTERM ends with exit 0 and a clean slot", { timeout: 25 * 60_000 }, async () => {
  const c = start(r);
  try {
    await wait("the draft PR is opened", () => pullsOf().length === 1, c, 20 * 60_000);
    const pull = pullsOf()[0]!;
    const head = (await sh("git", ["--git-dir", remote, "rev-parse", "refs/heads/kiln/site-1"])).stdout.trim();
    assert.equal(pull.draft, true);
    assert.equal(pull.sha, head, "the PR head is the commit the loop pushed");
    assert.match(head, /^[0-9a-f]{40}$/);
    await wait("the task is recorded as finished", () => ["PR_OPEN", "DONE"].includes(status(r, "site#1") ?? ""), c, 2 * 60_000);
    assert.deepEqual(lines(r, "net.log").filter((l) => l.startsWith("POST api.github.com/repos/acme/site/pulls")).length, 1, "exactly one PR was asked for");
    c.proc.kill("SIGTERM");
    const end = await Promise.race([c.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no exit within 90 s of SIGTERM; err: ${c.err.join("").slice(-600)}`)), 90_000))]);
    assert.deepEqual(end, { code: 0, signal: null }, c.err.join("").slice(-900));
    assert.ok(/stopped project site/.test(c.out.join("")), c.out.join(""));
    assert.deepEqual(await leftovers(t.id), [], "the slot of the pool is clean after the stop");
  } finally {
    c.proc.kill("SIGKILL");
  }
});
