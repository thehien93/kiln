import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ContractError, loadProject } from "../contract/index.ts";
import { gitBaseReader } from "../context/index.ts";
import { verifyGradedWith } from "../grader/verify.ts";
import { runGit } from "../git/index.ts";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { openRuntime } from "./runtime.ts";
import type { VerifyOptions } from "../verify/index.ts";
import type { Slot } from "../workspace/index.ts";
import { gradedForTest } from "../grader/test-support.ts";
import { createManagedPool } from "../scheduler/index.ts";
import { dockerWorkspace, gradingBase, portsOf } from "./docker-workspace.ts";
import { makeEnv, PASS } from "./test-kit.ts";

/** The slot is gone at engine start (recoverCrashedRuns destroyed it): whatever method runs first must make it. */
async function setup() {
  const e = await makeEnv({ steps: 1 });
  const calls: string[] = [];
  const slot = { projectId: "proj", slotId: "s1", runner: { name: "r" }, key: "proj.s1" } as unknown as Slot;
  const ws = dockerWorkspace({
    cfg: e.deps.cfg, git: e.git, store: e.deps.store, tmpDir: e.deps.tmpDir, clock: e.deps.clock, baseReader: e.deps.baseReader, slotId: "s1", slotEnv: {}, ports: {}, allowlist: [],
    api: {
      destroySlot: async () => void calls.push("destroy"),
      createSlot: async () => { calls.push("create"); return slot; },
      grade: async (o) => await verifyGradedWith(o, async (r) => { calls.push(`verify:${r.slot === slot}`); return PASS; }),
    },
  });
  return { e, calls, ws };
}

test("verify as the first call after a restart makes the slot instead of failing", async () => {
  const { e, calls, ws } = await setup();
  await ws.verify(e.base, "vtest-0001");
  assert.deepEqual(calls, ["destroy", "create", "verify:true"]);
  await ws.verify(e.base, "vtest-0002");
  assert.deepEqual(calls.slice(3), ["verify:true"], "the slot is made once");
  await ws.destroy();
  assert.equal(calls.at(-1), "destroy");
  e.close();
});

test("destroy with no slot made does nothing, and the next call makes one again", async () => {
  const { e, calls, ws } = await setup();
  await ws.destroy();
  assert.deepEqual(calls, []);
  await ws.verify(e.base, "vtest-0003");
  assert.deepEqual(calls, ["destroy", "create", "verify:true"]);
  e.close();
});

// Spec 7.4 step 1: the allowlist is read from `.kiln/project.yaml` at BASE. The project comes from `openRuntime` (runtime.ts: the file at the
// fetched base commit, through gitBaseReader), the same code the CLI runs, so a head that edits its own project.yaml changes nothing. The
// control reads the same file at the head and shows that it does say something else.
const TEMPLATE = readFileSync(new URL("../../../kit/templates/.kiln/project.yaml", import.meta.url), "utf8").replace("id: replace-me", "id: demo").replace("REPLACE-WITH-CODEX-MODEL-ID", "gpt-5.1-codex").replace("REPLACE-WITH-CLAUDE-MODEL-ID", "claude-sonnet-4-5").replace(/^repo:.*$/m, "repo: { path: /x, base_branch: main }");
const withRebuild = (list: string): string => TEMPLATE.replace(/^ {2}rebuild:.*$/m, `  rebuild: { manager: pnpm, packages: ${list} }`);
const TASK = `task_id: "demo#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`;
const dirs: string[] = [];
after(() => cleanup(...dirs));

async function graded(baseYaml: string, headYaml: string): Promise<{ given: VerifyOptions; atHead: unknown }> {
  const root = await tmp();
  dirs.push(root);
  const source = await initBare(join(root, "source.git"));
  const base = await commitFiles(source, { ".kiln": { "project.yaml": baseYaml } }, { branch: "main" });
  const head = await commitFiles(source, { ".kiln": { "project.yaml": headYaml } }, { parent: base, branch: "kiln/demo-1" });
  writeFileSync(join(root, "task.yaml"), TASK);
  const rt = await openRuntime({
    taskFile: join(root, "task.yaml"), repo: source, baseBranch: "main", home: join(root, "home"), env: { OPENAI_API_KEY: "k-0123456789", ANTHROPIC_API_KEY: "k-9876543210" },
    codexPricing: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 },
  });
  try {
    let given: VerifyOptions | undefined;
    const slot = { projectId: "demo", slotId: "s1", runner: { name: "r" }, key: "demo.s1" } as unknown as Slot;
    const d = rt.deps;
    const ws = dockerWorkspace({
      cfg: d.cfg, git: d.git, store: d.store, tmpDir: d.tmpDir, clock: d.clock, baseReader: d.baseReader, slotId: "s1", slotEnv: {}, ports: {}, allowlist: [],
      api: { destroySlot: async () => undefined, createSlot: async () => slot, grade: async (o) => await verifyGradedWith(o, async (r) => { given = r; return PASS; }) },
    });
    await runGit(["fetch", "--quiet", source, "refs/heads/kiln/demo-1:refs/heads/kiln/demo-1"], { gitDir: d.git.engineGit });
    await ws.verify(head, "vtest-0004");
    assert.ok(given !== undefined, "a grading run was made");
    const text = await (await gitBaseReader(source, head))(".kiln/project.yaml");
    return { given, atHead: loadProject(text!).workspace?.rebuild };
  } finally {
    rt.close();
  }
}
test("a head that adds a package to its own project.yaml does not get it built: the list comes from base", async () => {
  const r = await graded(withRebuild('["esbuild"]'), withRebuild('["esbuild", "evil-pkg"]'));
  assert.deepEqual(r.atHead, { manager: "pnpm", packages: ["esbuild", "evil-pkg"] }, "control: the head's own file does say so");
  assert.deepEqual(r.given.rebuild, { manager: "pnpm", packages: ["esbuild"] });
});

test("a head that adds a rebuild list to a base that has none gets no package built", async () => {
  const r = await graded(TEMPLATE.replace(/^ {2}rebuild:.*$/m, ""), withRebuild('["evil-pkg"]'));
  assert.deepEqual(r.atHead, { manager: "pnpm", packages: ["evil-pkg"] }, "control: the head's own file does say so");
  assert.equal(r.given.rebuild, undefined, "a missing field at base means that no package is built");
  assert.equal("rebuild" in r.given, false);
});

test("an empty list at base is passed on as it is: nothing to build", async () => {
  const r = await graded(withRebuild("[]"), withRebuild('["evil-pkg"]'));
  assert.deepEqual(r.given.rebuild, { manager: "pnpm", packages: [] });
});

test("workspace.ports and a slot index reach createSlot, so the evaluator's app has a grader port", async () => {
  const e = await makeEnv({ steps: 1 });
  try {
    let given: Parameters<typeof import("../workspace/index.ts").createSlot>[0] | undefined;
    const cfg = { ...e.deps.cfg, project: { ...e.deps.cfg.project, workspace: { ports: { app: 3000 } } } };
    assert.deepEqual(portsOf(cfg.project), { app: 3000 }, "the project's ports are what the runtime passes");
    assert.deepEqual(portsOf(e.deps.cfg.project), {});
    const ws = dockerWorkspace({
      cfg, git: e.git, store: e.deps.store, tmpDir: e.deps.tmpDir, clock: e.deps.clock, baseReader: e.deps.baseReader, slotId: "s1", slotEnv: {}, ports: portsOf(cfg.project), allowlist: [],
      api: { destroySlot: async () => undefined, createSlot: async (o) => { given = o; return { key: "k" } as unknown as Slot; } },
    });
    await ws.slotHandle();
    assert.deepEqual(given?.ports, { app: 3000 });
    assert.equal(given?.slotIndex, 0);
  } finally {
    e.close();
  }
});

// workspace.services (#178): the project at base decides, through `openRuntime`, whether the slot has a database and whether each grading
// container asks for one. The slot is made with it, and the grading options (both runs, the setup classification, the app of the evaluator
// all take `gradingBase`) carry it.
const withServices = (list: string): string => TEMPLATE.replace(/^ {2}rebuild:.*$/m, `  rebuild: { manager: pnpm, packages: [esbuild] }\n  services: ${list}`);
async function runtimeOf(yaml: string) {
  const root = await tmp();
  dirs.push(root);
  const source = await initBare(join(root, "source.git"));
  await commitFiles(source, { ".kiln": { "project.yaml": yaml } }, { branch: "main" });
  writeFileSync(join(root, "task.yaml"), TASK);
  return await openRuntime({
    taskFile: join(root, "task.yaml"), repo: source, baseBranch: "main", home: join(root, "home"), env: { OPENAI_API_KEY: "k-0123456789", ANTHROPIC_API_KEY: "k-9876543210" },
    codexPricing: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 },
  });
}

test("services: [postgres] at base gives the slot a database and every grading container its own; no services gives neither", async () => {
  for (const [yaml, want] of [[withServices("[postgres]"), true], [withServices("[]"), false], [TEMPLATE, false]] as const) {
    const rt = await runtimeOf(yaml);
    try {
      const d = rt.deps;
      let made: Parameters<typeof import("../workspace/index.ts").createSlot>[0] | undefined;
      let graded: VerifyOptions | undefined;
      const slot = { projectId: "demo", slotId: "s1", runner: { name: "r" }, key: "demo.s1" } as unknown as Slot;
      const ws = dockerWorkspace({
        cfg: d.cfg, git: d.git, store: d.store, tmpDir: d.tmpDir, clock: d.clock, baseReader: d.baseReader, slotId: "s1", slotEnv: {}, ports: {}, allowlist: [],
        api: { destroySlot: async () => undefined, createSlot: async (o) => { made = o; return slot; }, grade: async (o) => await verifyGradedWith(o, async (r) => { graded = r; return PASS; }) },
      });
      await ws.verify(d.cfg.baseSha, "vtest-0010");
      assert.equal(made?.database, want ? true : undefined, "the slot");
      assert.equal(graded?.database, want ? true : undefined, "the grading run");
      assert.equal(gradingBase(d.cfg, {}).database, want ? true : undefined, "the base of the setup runners and of the evaluator's app");
    } finally {
      rt.close();
    }
  }
});

test("an unknown service is a config error when the project is loaded, before anything is made or paid", async () => {
  await assert.rejects(runtimeOf(withServices("[postgres, mysql]")), (e: unknown) => e instanceof ContractError && e.code === "unknown_service" && /mysql/.test(e.message));
});

test("a slot handed out by the pool is used as it is: none is made or destroyed here, verify runs in it", async () => {
  const e = await makeEnv({ steps: 1 });
  const calls: string[] = [];
  const slot = { projectId: "proj", slotId: "pool-1", ports: {}, runner: { name: "r" }, key: "proj.pool-1" } as unknown as Slot;
  const ws = dockerWorkspace({
    cfg: e.deps.cfg, git: e.git, store: e.deps.store, tmpDir: e.deps.tmpDir, clock: e.deps.clock, baseReader: e.deps.baseReader, slotId: "pool-1", slotEnv: {}, ports: {}, allowlist: [], slot,
    api: {
      destroySlot: async () => void calls.push("destroy"), createSlot: async () => { calls.push("create"); return slot; },
      grade: async (o) => { calls.push(`verify:${o.slot === slot}`); return gradedForTest(PASS, "b".repeat(40)); },
    },
  });
  await ws.verify("a".repeat(40), "vtest-0009");
  await ws.destroy();
  assert.deepEqual(calls, ["verify:true"], "no create, no destroy: the pool owns the slot");
  e.close();
});

test("a borrowed slot that is not the one the options describe is refused: another project, another slot id, other port names", async () => {
  const e = await makeEnv({ steps: 1 });
  const base = { cfg: e.deps.cfg, git: e.git, store: e.deps.store, tmpDir: e.deps.tmpDir, clock: e.deps.clock, baseReader: e.deps.baseReader, slotEnv: {}, allowlist: [] };
  const mk = (over: object) => ({ projectId: "proj", slotId: "pool-1", ports: {}, runner: { name: "r" }, key: "proj.pool-1", ...over }) as unknown as Slot;
  assert.throws(() => dockerWorkspace({ ...base, slotId: "pool-1", ports: {}, slot: mk({ projectId: "other" }) }), /belongs to project other/);
  assert.throws(() => dockerWorkspace({ ...base, slotId: "s1", ports: {}, slot: mk({}) }), /borrowed slot is pool-1/);
  assert.throws(() => dockerWorkspace({ ...base, slotId: "pool-1", ports: { app: 3000 }, slot: mk({}) }), /has ports \[\]/);
  assert.throws(() => dockerWorkspace({ ...base, slotId: "pool-1", ports: {}, slot: mk({ ports: { app: 3010 } }) }), /has ports \[app\]/);
  assert.doesNotThrow(() => dockerWorkspace({ ...base, slotId: "pool-1", ports: { app: 3000 }, slot: mk({ ports: { app: 3010 } }) }));
  e.close();
});

// `kiln run`: the slot comes from a pool of one, with the same quarantine and the same clean-up as under the scheduler.
async function pooled(o: { failDestroy?: boolean } = {}) {
  const e = await makeEnv({ steps: 1 });
  const calls: string[] = [];
  const reports: string[] = [];
  const slot = { projectId: "proj", slotId: "s0", runner: { name: "r" }, key: "proj.s0" } as unknown as Slot;
  const pool = createManagedPool({
    store: e.store, projectId: "proj", size: 1, slot: { mirrorPath: e.git.mirrorGit, env: {}, allowlist: [] }, report: (q) => { reports.push(q.slotId); },
    create: async () => { calls.push("create"); return slot; },
    destroy: async () => { calls.push("destroy"); if (o.failDestroy) throw new Error("docker rm failed"); },
  });
  const ws = dockerWorkspace({
    cfg: e.deps.cfg, git: e.git, store: e.deps.store, tmpDir: e.deps.tmpDir, clock: e.deps.clock, baseReader: e.deps.baseReader, slotId: "s0", slotEnv: {}, ports: {}, allowlist: [],
    pool, beforePool: async () => { calls.push("leftovers"); },
    api: { grade: async (g) => await verifyGradedWith(g, async () => PASS) },
  });
  return { e, calls, reports, ws, pool };
}

test("kiln run takes its slot from the pool on first use, after the leftovers are cleaned, once; destroy gives it back", async () => {
  const { e, calls, ws, pool } = await pooled();
  assert.deepEqual(calls, [], "nothing is made before the workspace needs it");
  await ws.verify(e.base, "vtest-0010");
  await ws.verify(e.base, "vtest-0011");
  assert.deepEqual(calls, ["leftovers", "create"]);
  assert.deepEqual(pool.holders(), ["proj#1"]);
  await ws.destroy();
  assert.deepEqual(calls, ["leftovers", "create", "destroy"]);
  assert.deepEqual(pool.holders(), []);
  e.close();
});

test("kiln run: a slot that cannot be removed is quarantined and reported like under the scheduler, and the next run refuses to reuse it", async () => {
  const { e, reports, ws, pool } = await pooled({ failDestroy: true });
  await ws.verify(e.base, "vtest-0012");
  await ws.destroy();
  assert.deepEqual(reports, ["s0"]);
  assert.deepEqual(pool.quarantined().map((q) => q.slotId), ["s0"]);
  const again = await pool.acquire("proj#2");
  assert.equal(again.kind, "full", "the quarantined slot is not handed out again");
  e.close();
});

test("kiln run with every slot in quarantine says so and names the commands, it does not hang or make a slot", async () => {
  const { e, calls, ws, pool } = await pooled({ failDestroy: true });
  await ws.verify(e.base, "vtest-0013");
  await ws.destroy();
  calls.length = 0;
  void pool;
  await assert.rejects(ws.verify(e.base, "vtest-0014"), /in quarantine.*kiln slots/);
  assert.ok(!calls.includes("create"));
  e.close();
});
