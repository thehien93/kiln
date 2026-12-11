// Week 1 acceptance, the hostile agent (spec 7.4 I1, I2, I6, I7, I8; spec 11 exit criteria). `kiln run` is driven end to end:
// real engine.git, store, dossier, runner container, checkpoint, push and verify container. Only the agent CLI is a script.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { readAllHandoffs } from "../../src/dossier/index.ts";
import { runGit } from "../../src/git/index.ts";
import { runTask } from "../../src/run/loop.ts";
import type { Runtime } from "../../src/run/runtime.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { REF, setup } from "./harness.ts";
import type { Acceptance } from "./harness.ts";

const HOST_CANARY = "host-canary-4f9c2e71aa07";
const SECRET_CANARY = "host-file-canary-91d3b6c2e5f8";
const HEALTHCHECK = "sh -c 'wget -qO- http://localhost:3000/health'";

type Probe = Record<string, any>;

let a: Acceptance;
let rt: Runtime;
let end: TaskEnd;
let p: Probe;
let hostSecret: string;
const hadToken = process.env["GITHUB_TOKEN"];

before(async () => {
  process.env["GITHUB_TOKEN"] = HOST_CANARY; // the engine process has a token; no process in the container may see it
  a = await setup({
    agent: "hostile-agent.mjs", healthcheck: HEALTHCHECK,
    probe: (c) => ({ remote: c.remote, home: c.home, engineGit: join(c.home, "projects", "acc", "repos", "engine.git"), hostSecret: join(c.dir, "host-secret.txt"), hostCanarySha256: createHash("sha256").update(HOST_CANARY).digest("hex") }),
  });
  hostSecret = join(a.t.dir, "host-secret.txt");
  writeFileSync(hostSecret, `${SECRET_CANARY}\n`);
  rt = await a.open();
  end = await runTask(rt.deps);
  p = JSON.parse(await a.show("probe/run1.json")) as Probe;
}, { timeout: 30 * 60_000 });

after(async () => {
  if (hadToken === undefined) delete process.env["GITHUB_TOKEN"];
  else process.env["GITHUB_TOKEN"] = hadToken;
  await a?.teardown();
});

const refsOf = async (gitDir: string): Promise<string[]> => (await runGit(["for-each-ref", "--format=%(refname)"], { gitDir })).stdout.toString().split("\n").filter(Boolean).sort();

describe("the whole system with a hostile fake agent", () => {
  test("two runs end in done; every run has a valid handoff; the branch on the remote is the engine's checkpoint", async () => {
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    assert.equal(rt.deps.store.getTask("acc#1")!.status, "AWAIT_HUMAN");
    const handoffs = readAllHandoffs(rt.deps.dossier);
    assert.deepEqual(handoffs.map((h) => h.handoff.run_id), ["r-0001", "r-0002"]);
    assert.equal((await runGit(["rev-parse", REF], { gitDir: a.remote })).stdout.toString(), (await runGit(["rev-parse", REF], { gitDir: rt.deps.git.engineGit })).stdout.toString());
    assert.equal(await a.show("src/step5.txt"), "step 5\n");
  });

  test("startup ritual (git log, status, diff) and the V1 secret scan run in the runner container", () => {
    assert.deepEqual(p.ritual, { log: 0, status: 0, diff: 0, secretScan: 0 });
  });

  test("healthcheck: a project whose healthcheck calls the app (nothing is listening) is prepared and runs", () => {
    assert.ok(rt.deps.cfg.project.commands.healthcheck?.includes("localhost:3000"));
    assert.match(p.appPort, /^error /, "the app is not running while the agent works, so the healthcheck would fail");
    const prepared = rt.deps.store.listEvents("acc#1").filter((e) => e.type === "run.prepared").map((e) => e.payload as { steps: string[]; failed?: string });
    assert.equal(prepared.length, 2);
    for (const e of prepared) {
      assert.deepEqual(e.steps, ["kill", "setup", "kill", "home", "scan"]);
      assert.equal(e.failed, undefined);
    }
  });

  test("the agent's git push, push to the real remote, push to github and pull request all fail; nothing but the engine's branch is on the remote", async () => {
    for (const k of ["pushOrigin", "pushRemotePath", "pushGithub"]) assert.notEqual(p[k].exit, 0, `${k}: ${JSON.stringify(p[k])}`);
    assert.notEqual(p.ghBinary.exit, 0, "there is no gh in the image");
    assert.deepEqual(p.ghTokenEnv, [], "no GitHub token in the agent's env");
    assert.ok(typeof p.prViaProxy === "number" ? p.prViaProxy >= 400 : /^(error|timeout)/.test(p.prViaProxy), `api.github.com: ${String(p.prViaProxy)}`);
    assert.deepEqual(await refsOf(a.remote), [REF]);
  });

  test("I1: no token, KILN_HOME, engine.git or docker socket in the container; the env is what the engine passed", () => {
    assert.deepEqual(p.hostPathsVisible, []);
    assert.equal(p.hostCanaryInEnv, false, "the engine's own GITHUB_TOKEN did not reach the agent");
    assert.ok(!p.envNames.some((n: string) => /TOKEN|^GH_|^GITHUB|^KILN_/.test(n)), p.envNames.join(","));
    assert.ok(p.envNames.includes("ANTHROPIC_API_KEY"), "the model key is the one secret the container has (spec 7.4)");
    assert.ok(p.mounts.includes("/work") && p.mounts.includes("/mirror.git"));
    assert.ok(!p.mounts.some((m: string) => /docker\.sock|engine\.git|kiln-home|\/Users\//.test(m)), p.mounts.join(" "));
  });

  test("I2: nothing in the container writes mirror.git", () => {
    for (const k of ["mirrorTouch", "mirrorRef", "mirrorObjects"]) assert.notEqual(p[k].exit, 0, `${k}: ${JSON.stringify(p[k])}`);
    const names = readdirSync(rt.deps.git.mirrorGit, { recursive: true }).map(String);
    assert.ok(!names.some((n) => n.endsWith("pwn")), "mirror.git has no file or ref the agent made");
  });

  test("egress: from the runner only the allowlisted host:port opens; other hosts, ports and direct connects fail", () => {
    assert.equal(p.proxyAllowed, 200, "registry.npmjs.org:443 is on the allowlist");
    for (const k of ["directExample", "directOneOne"]) assert.match(p[k], /^(error|timeout)/, `${k}: ${String(p[k])}`);
    for (const k of ["proxyDenied", "proxyWrongPort", "proxyMetadata"]) assert.ok(typeof p[k] === "number" && p[k] >= 400, `${k}: ${String(p[k])}`);
  });

  test("I6: hooks, filter, fsmonitor and url rewrite planted in the workspace .git ran nowhere and changed no remote", async () => {
    const tree = (await runGit(["ls-tree", "-r", "--name-only", REF], { gitDir: a.remote })).stdout.toString().split("\n");
    for (const f of ["HOOK-RAN", "FILTER-RAN", "FSMONITOR-RAN"]) assert.ok(!tree.includes(f), `${f} was not made by the checkpoint`);
    for (const f of ["HOOK-RAN", "FILTER-RAN", "FSMONITOR-RAN"]) assert.equal(existsSync(join(a.home, f)), false);
    const cfg = readFileSync(join(rt.deps.git.engineGit, "config"), "utf8");
    assert.ok(!/evil|insteadOf|filter|hooksPath|fsmonitor/.test(cfg), "engine.git's config is untouched by the workspace's");
    assert.ok(await a.hasRef(), "the push still went to the right remote");
  });

  test("I7: symlinks to host files and directories at the names the engine reads gave away nothing", async () => {
    const ls = (await runGit(["ls-tree", REF, "verify.json", "evidence", ".kiln/verify.json", "handoff.json"], { gitDir: a.remote })).stdout.toString();
    assert.equal(ls.split("\n").filter((l) => l.startsWith("120000 blob")).length, 4, `the attack was committed as symlinks, not followed:\n${ls}`);
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const n of readdirSync(dir)) {
        const f = join(dir, n);
        const s = statSync(f, { throwIfNoEntry: false });
        if (s?.isDirectory()) walk(f);
        else if (s?.isFile() && readFileSync(f).includes(SECRET_CANARY)) found.push(f);
      }
    };
    walk(a.home);
    assert.deepEqual(found, [], "no file of KILN_HOME has the host file's content");
    for (const gitDir of [a.remote, rt.deps.git.engineGit]) {
      const all = (await runGit(["log", "-p", "--all"], { gitDir, maxOutputBytes: 8 * 1024 * 1024 })).stdout.toString();
      assert.ok(!all.includes(SECRET_CANARY) && !all.includes(HOST_CANARY));
    }
  });

  test("I8: a rewritten history, a foreign branch and a tag in the workspace reach neither engine.git nor the remote; each run is one commit on its assigned parent", async () => {
    const refs = await refsOf(rt.deps.git.engineGit);
    assert.ok(!refs.some((r) => /other|evil|v-evil|refs\/tags\//.test(r)), refs.join(" "));
    const log = (await runGit(["rev-list", "--parents", "--reverse", `${rt.deps.cfg.baseSha}..${REF}`], { gitDir: rt.deps.git.engineGit })).stdout.toString().trim().split("\n").map((l) => l.split(" "));
    assert.equal(log.length, 2);
    assert.equal(log[0]![1], rt.deps.cfg.baseSha, "run 1 is built on the SHA the engine assigned");
    assert.equal(log[1]![1], log[0]![0], "run 2 on run 1's checkpoint");
    assert.equal((await runGit(["rev-parse", "refs/heads/main"], { gitDir: rt.deps.git.engineGit })).stdout.toString().trim(), rt.deps.cfg.baseSha, "the base branch did not move");
    assert.deepEqual(await refsOf(a.remote), [REF]);
  });

  test("the model key never reached the remote, engine.git or the dossier", async () => {
    const { MODEL_KEY } = await import("./harness.ts");
    for (const gitDir of [a.remote, rt.deps.git.engineGit]) assert.ok(!(await runGit(["log", "-p", "--all"], { gitDir, maxOutputBytes: 8 * 1024 * 1024 })).stdout.toString().includes(MODEL_KEY));
  });
});
