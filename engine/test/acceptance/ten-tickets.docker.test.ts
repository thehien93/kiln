// Week 3 exit criterion "10 tickets from the tracker to a Draft PR without an extra prompt; no duplicate PR; no 2 workers on 1 task" (#197), through the same composition as the acceptance test of `kiln start` (#155): the real process, the real intake, planner, loop, slot pool, verify, evaluator port and container, and Finalize, with only the
// outer edge fake: GitHub and the model behind `fetch` (fake-net.ts) and the model CLIs inside the runner and the evaluator container (scripts). The
// branch is pushed to a local bare repository, and the fake GitHub reads the head of its branches from there.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { initBare } from "../../src/git/test-helpers.ts";
import { ensureEvalImage } from "../../src/evaluate/image.ts";
import { ensureVerifyImage } from "../../src/verify/index.ts";
import { docker } from "../../src/workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../workspace/docker-helpers.ts";
import type { TestEnv } from "../workspace/docker-helpers.ts";
import { readNet } from "../../src/start/fake-net.ts";
import { PROJECT, lines, reader, rig, start, status, wait } from "../../src/start/process-kit.ts";
import type { Rig } from "../../src/start/process-kit.ts";

const sh = promisify(execFile);
const read = (name: string): string => readFileSync(new URL(`../../src/run/${name}`, import.meta.url), "utf8");
const APP = `import http from "node:http";\nhttp.createServer((q, r) => r.end("ok")).listen(Number(process.env.PORT), "0.0.0.0");\n`;
const HEALTH = `fetch("http://127.0.0.1:" + process.env.PORT + "/").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));\n`;
const YAML = PROJECT.replace(/^commands:.*$/m, `commands: { setup: make -f Makefile setup, setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make -f Makefile start, healthcheck: make -f Makefile healthcheck, verify: scripts/verify }`)
  .replace(/^workspace:.*$/m, "workspace: { ports: { app: 3000 }, writable_paths: [.cache, coverage, test-results], dependency_paths: [node_modules] }")
  .concat("knowledge: { index: AGENTS.md }\n");

/** The fake GitHub rewrites its state file while the engine runs: a read in the middle of a write is not a state. */
const pullsOf = (): NonNullable<ReturnType<typeof readNet>["pulls"]> => { try { return readNet(r.net).pulls ?? []; } catch { return []; } };

const TICKETS = Number(process.env["KILN_TICKETS"] ?? 10);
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
  r = await rig(Array.from({ length: TICKETS }, (_, k) => k + 1), {}, YAML, { Makefile: makefile, "tools/app.mjs": APP, "tools/health.mjs": HEALTH, "tools/e2e-agent.mjs": ["100755", read("e2e-agent.mjs")] });
  r.scenario.docker = { labels: t.labels, image: t.image, verifyImage, evalImage, remote, agentBinary: "/work/tools/e2e-agent.mjs" };
  // The runner's user must read the mirror under the home of the engine.
  await sh("mkdir", ["-p", r.home]);
  await sh("chmod", ["-R", "a+rX", dirname(r.home), remote]);
}, { timeout: 12 * 60_000 }); // under the job's 15 minutes: a hang of the image build ends here, not in a cancelled job

after(async () => {
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await docker(["image", "rm", evalImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await r?.cleanup();
  await t?.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
}, { timeout: 5 * 60_000 });

test("ten tickets go from the tracker to ten draft PRs: no prompt in between, one PR per branch and per ticket, one claim and one comment each, the pool is clean after the stop", { timeout: 14 * 60_000 }, async () => {
  const c = start(r);
  const t0 = Date.now();
  const timeline: string[] = [];
  let last = "";
  /** What a person needs when this hangs: the state of each ticket, the PRs and the last lines the engine wrote (L144). */
  const state = (): string => `${Array.from({ length: TICKETS }, (_, k) => `${k + 1}:${status(r, `site#${k + 1}`) ?? "-"}`).join(" ")} prs=${pullsOf().length}`;
  const sampler = setInterval(() => { const now = state(); if (now !== last) { last = now; timeline.push(`+${Math.round((Date.now() - t0) / 1000)}s ${now}`); } }, 2000);
  /** The last events of every task that is not at PR_OPEN: why it is where it is. */
  const events = (): string => { const st = reader(r); try { return Array.from({ length: TICKETS }, (_, k) => `site#${k + 1}`).filter((id) => status(r, id) !== "PR_OPEN").map((id) => `${id}: ${st.listEvents(id).slice(-4).map((e) => `${e.type} ${JSON.stringify(e.payload).slice(0, 220)}`).join(" / ")}`).join(" || "); } finally { st.close(); } };
  const describe = (): string => `${events()}; ` + `${timeline.slice(-12).join(" | ")}; engine: ${c.err.join("").split("\n").slice(-12).join(" | ").slice(-1500)}`;
  try {
    // A healthy run alone on a warm machine needs about nine minutes (527 s measured: three runs of about 100 s each, three at a time, four rounds); the job's limit is fifteen: a hang ends here, with the state of every ticket.
    await wait("ten draft PRs", () => { if (c.err.join("").includes("dispatch.stopped")) throw new Error("the engine stopped its own dispatch"); return pullsOf().length >= TICKETS; }, c, 12 * 60_000).catch((e: unknown) => { throw new Error(`${String(e)}; ${describe()}`); });
    if (process.env["KILN_TIMELINE"] !== undefined) console.log(timeline.join("\n"));
    await new Promise((res) => setTimeout(res, 5000)); // a duplicate would show here
    const pulls = pullsOf();
    assert.equal(pulls.length, TICKETS, "no more than one PR per ticket");
    assert.equal(new Set(pulls.map((p) => p.branch)).size, TICKETS, "no branch has two PRs");
    for (let n = 1; n <= TICKETS; n++) {
      const pull = pulls.find((p) => p.branch === `kiln/site-${n}`);
      assert.ok(pull, `ticket ${n} has its PR`);
      const head = (await sh("git", ["--git-dir", remote, "rev-parse", `refs/heads/kiln/site-${n}`])).stdout.trim();
      assert.equal(pull.draft, true);
      assert.equal(pull.sha, head, `ticket ${n}: the PR head is the commit the loop pushed`);
    }
    assert.equal(lines(r, "net.log").filter((l) => l.startsWith("POST api.github.com/repos/acme/site/pulls")).length, TICKETS, "exactly one PR was asked for per ticket");
    const issues = readNet(r.net).issues;
    for (const i of issues) assert.equal(i.comments.filter((x) => x.body.includes("kiln:pr")).length, 1, `ticket ${i.number}: one link comment`);
    for (let n = 1; n <= TICKETS; n++) await wait(`site#${n} recorded`, () => ["PR_OPEN", "DONE"].includes(status(r, `site#${n}`) ?? ""), c, 2 * 60_000);
    c.proc.kill("SIGTERM");
    const end = await Promise.race([c.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no exit within 90 s of SIGTERM; err: ${c.err.join("").slice(-600)}`)), 90_000))]);
    assert.deepEqual(end, { code: 0, signal: null }, c.err.join("").slice(-900));
    assert.deepEqual(await leftovers(t.id), [], "no slot of the pool is left after the stop");
  } finally {
    clearInterval(sampler);
    c.proc.kill("SIGKILL");
  }
});
