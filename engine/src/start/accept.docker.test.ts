// The acceptance test of `kiln start` (#155): the real process, the real intake, planner, loop, slot pool, verify, evaluator port and container, and Finalize, with only the
// outer edge fake: GitHub and the model behind `fetch` (fake-net.ts) and the model CLIs inside the runner and the evaluator container (scripts). The
// branch is pushed to a local bare repository, and the fake GitHub reads the head of its branches from there.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { initBare } from "../git/test-helpers.ts";
import { ensureEvalImage } from "../evaluate/image.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { readNet } from "./fake-net.ts";
import { PROJECT, lines, rig, start, status, wait } from "./process-kit.ts";
import type { Rig } from "./process-kit.ts";

const sh = promisify(execFile);
const APP = `import http from "node:http";\nhttp.createServer((q, r) => r.end("ok")).listen(Number(process.env.PORT), "0.0.0.0");\n`;
const HEALTH = `fetch("http://127.0.0.1:" + process.env.PORT + "/").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));\n`;
const YAML = PROJECT.replace(/^commands:.*$/m, `commands: { setup: make -f Makefile setup, setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make -f Makefile start, healthcheck: make -f Makefile healthcheck, verify: scripts/verify }`)
  .replace(/^workspace:.*$/m, "workspace: { ports: { app: 3000 }, writable_paths: [.cache, coverage, test-results], dependency_paths: [node_modules] }")
  .concat("knowledge: { index: AGENTS.md }\n");

/** The fake GitHub rewrites its state file while the engine runs: a read in the middle of a write is not a state. */
const pullsOf = (): NonNullable<ReturnType<typeof readNet>["pulls"]> => { try { return readNet(r.net).pulls ?? []; } catch { return []; } };

let t: TestEnv;
let verifyImage: string;
let evalImage: string;
let r: Rig;
let remote: string;

before(async () => {
  t = await setupTestEnv();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  evalImage = await ensureEvalImage({ tag: `kiln-eval-test:${t.id}`, labels: t.labels });
  remote = await initBare(join(t.dir, "remote.git"));
  const makefile = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}\nINSTALL_CMD = true\nGENERATE_CMD = true\nSTART_CMD = node tools/app.mjs\nHEALTHCHECK_CMD = node tools/health.mjs\n`;
  // The scripted agent CLI of the e2e test of `kiln run`: a plan run answers with a plan (the real planner stage runs), an implement run writes three files.
  r = await rig([1], {}, YAML, { Makefile: makefile, "tools/app.mjs": APP, "tools/health.mjs": HEALTH, "tools/agent.mjs": ["100755", readFileSync(new URL("./accept-agent.mjs", import.meta.url), "utf8")] });
  r.scenario.docker = { labels: t.labels, image: t.image, verifyImage, evalImage, remote, agentBinary: "/work/tools/agent.mjs" };
  // The runner's user must read the mirror under the home of the engine.
  await sh("mkdir", ["-p", r.home]);
  await sh("chmod", ["-R", "a+rX", dirname(r.home), remote]);
}, { timeout: 30 * 60_000 });

after(async () => {
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await docker(["image", "rm", evalImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await r?.cleanup();
  await t?.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
}, { timeout: 5 * 60_000 });

/** What the test sees of the docker side while the task runs: every slot id in a container name (runner, proxy, grading and evaluator containers all carry it) and the ids of the runner containers. */
function watchDocker(id: string): { slots: Set<string>; runners: Set<string>; stop: () => Promise<void> } {
  const out = { slots: new Set<string>(), runners: new Set<string>() };
  let on = true;
  const loop = (async () => {
    while (on) {
      const names = (await docker(["ps", "-a", "--filter", `label=kiln.test=${id}`, "--format", "{{.Names}}"], { timeoutMs: 60_000 }).catch(() => "")).split("\n").filter(Boolean);
      for (const n of names) {
        const slot = n.split(".").find((p) => /^s\d+$/.test(p));
        if (slot !== undefined) out.slots.add(slot);
        if (/^kiln\.site\.s\d+\.runner$/.test(n)) out.runners.add((await docker(["inspect", "-f", "{{.Id}}", n], { timeoutMs: 60_000 }).catch(() => "")).trim());
      }
      await new Promise((r) => setTimeout(r, 700));
    }
  })();
  return { ...out, stop: async () => { on = false; await loop; } };
}

test("a ticket of a trusted person goes through intake, a slot of the pool, the agent, verify and evaluation to one draft PR with the right head; SIGTERM ends with exit 0 and a clean slot", { timeout: 25 * 60_000 }, async () => {
  const c = start(r);
  const seen = watchDocker(t.id);
  try {
    await wait("the draft PR is opened", () => pullsOf().length === 1, c, 20 * 60_000);
    const pull = pullsOf()[0]!;
    const head = (await sh("git", ["--git-dir", remote, "rev-parse", "refs/heads/kiln/site-1"])).stdout.trim();
    assert.equal(pull.wasDraft, true, "the engine opens a draft");
    assert.equal(pull.sha, head, "the PR head is the commit the loop pushed");
    assert.match(head, /^[0-9a-f]{40}$/);
    await wait("the task is recorded as finished and waits for a person (#216)", () => status(r, "site#1") === "AWAIT_HUMAN", c, 2 * 60_000);
    assert.equal(pullsOf()[0]!.draft, false, "the PR is ready for review");
    assert.deepEqual(lines(r, "net.log").filter((l) => l.startsWith("POST api.github.com/repos/acme/site/pulls")).length, 1, "exactly one PR was asked for");
    await seen.stop();
    assert.deepEqual([...seen.slots], ["s0"], "the whole task, agent, verify, evaluation and app, ran in the one slot of the pool: no slot under another name was ever made");
    assert.deepEqual(lines(r, "slots.log"), ["create s0"], "the pool made one slot for the one task");
    const ranIn = (await sh("git", ["--git-dir", remote, "show", "refs/heads/kiln/site-1:src/ran-in.txt"])).stdout.trim();
    assert.equal(seen.runners.size, 1, `one runner container: ${[...seen.runners].join(" ")}`);
    assert.ok([...seen.runners][0]!.startsWith(ranIn) && ranIn.length >= 12, `the agent ran in the runner container the pool made (${ranIn})`);
    c.proc.kill("SIGTERM");
    const end = await Promise.race([c.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no exit within 90 s of SIGTERM; err: ${c.err.join("").slice(-600)}`)), 90_000))]);
    assert.deepEqual(end, { code: 0, signal: null }, c.err.join("").slice(-900));
    assert.ok(/stopped project site/.test(c.out.join("")), c.out.join(""));
    assert.deepEqual(await leftovers(t.id), [], "the slot of the pool is clean after the stop");
  } finally {
    await seen.stop();
    c.proc.kill("SIGKILL");
  }
});
