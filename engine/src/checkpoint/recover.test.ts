import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { makeRedactor } from "../adapters/agent/index.ts";
import { initDossier, readAllHandoffs } from "../dossier/index.ts";
import { runGit } from "../git/index.ts";
import { cleanup, commitFiles } from "../git/test-helpers.ts";
import { CLEAN, MARKER } from "../publish/fixtures/refs.ts";
import type { SlotInfo } from "../workspace/index.ts";
import { AGENT_EVENT, recordAssignment, recoverCrashedRuns } from "./index.ts";
import type { Assignment, RecoverContext } from "./index.ts";
import { REF, TASK, listTree, makeFx, put, show, wgit } from "./test-fixtures.ts";
import type { Fx } from "./test-fixtures.ts";

/** No part of it stands twice, so a part that is left can only come from the cut. */
const KEY = Array.from({ length: 24 }, (_, i) => (i * 7919 + 4093).toString(36)).join("-");
const dirs: string[] = [];
const stores: Fx["store"][] = [];
after(async () => { for (const s of stores) s.close(); await cleanup(...dirs); });

const TASK_YAML = `task_id: "${TASK}"
type: bugfix
title: T
objective: O
acceptance_criteria:
  - A
verification:
  required: [V1]
readiness: ready
`;

interface Rec { fx: Fx; ctx: RecoverContext; destroyed: string[]; slot: SlotInfo; home: string }

async function setup(role = "implement", files?: Parameters<typeof makeFx>[0], assign?: (fx: Fx) => Promise<Partial<Assignment>>): Promise<Rec> {
  const fx = await makeFx(files);
  dirs.push(fx.dir);
  stores.push(fx.store);
  const home = join(fx.dir, "home");
  mkdirSync(home, { recursive: true });
  initDossier(home, "proj", TASK_YAML);
  const run = fx.store.reserveRun(TASK, role);
  const a: Assignment = { projectId: "proj", slotId: "s1", runLabel: "r-0001", role, attempt: 1, agent: { runtime: "claude", model: "m" }, assignedSha: fx.base, ref: REF, ...(assign ? await assign(fx) : {}) };
  recordAssignment(fx.store, TASK, run.id, a);
  for (const t of ["one", "two"]) fx.store.appendEvent({ taskId: TASK, runId: run.id, type: AGENT_EVENT, payload: t });
  const slot: SlotInfo = { projectId: "proj", slotId: "s1", containers: [], networks: [], volumes: [] };
  const destroyed: string[] = [];
  const ctx: RecoverContext = {
    ...fx.ctx, store: fx.store, home, redact: makeRedactor({ MODEL_KEY: KEY }),
    pushFor: () => ({ remoteUrl: fx.remote, base: fx.base, scanner: CLEAN }),
    runnerFor: () => fx.runner,
    slots: { list: async () => [slot], destroy: async (p, s) => { destroyed.push(`${p}.${s}`); } },
  };
  return { fx, ctx, destroyed, slot, home };
}

const dossierOf = (r: Rec) => initDossier(r.home, "proj", TASK_YAML).dossier;

describe("recovery", () => {
  test("agent committed itself with a fake step and edited AGENTS.md: one wip-crash checkpoint, parent AGENTS.md, crash handoff, slot gone", async () => {
    const r = await setup();
    const { fx } = r;
    await put(fx.work, "AGENTS.md", "evil\n");
    await put(fx.work, "src/b.ts", "b\n");
    await wgit(fx.work, ["add", "-A"]);
    await wgit(fx.work, ["commit", "--quiet", "-m", "x\n\nKiln-Step: plan#1"]);
    const rep = await recoverCrashedRuns(r.ctx);
    assert.deepEqual(rep.outcomes.map((o) => o.action), ["checkpointed"]);
    const head = (await runGit(["rev-parse", REF], { gitDir: fx.project.engineGit })).stdout.toString().trim();
    const raw = (await runGit(["cat-file", "commit", head], { gitDir: fx.project.engineGit })).stdout.toString();
    assert.match(raw, new RegExp(`parent ${fx.base}\n`));
    assert.match(raw, /Kiln-Step: wip-crash\n$/);
    assert.ok(!raw.includes("plan#1"));
    assert.equal(await show(fx.project.engineGit, head, "AGENTS.md"), "parent agents\n");
    assert.ok((await listTree(fx.project.engineGit, head)).includes("src/b.ts"));
    assert.deepEqual(r.destroyed, ["proj.s1"]);
    assert.equal(fx.store.listOpenRuns().length, 0);
    const hs = readAllHandoffs(dossierOf(r));
    assert.equal(hs.length, 1);
    const h = hs[0]!.handoff;
    assert.equal(h.status, "partial");
    assert.match(h.summary, /^run bị ngắt: /);
    assert.deepEqual(h.completed_steps, []);
    assert.ok(h.notes.some((n) => n.includes("src/b.ts")));
    assert.ok(h.notes.some((n) => n.includes("one\ntwo")));
    assert.ok(h.notes.some((n) => n.includes("restored AGENTS.md")));
    assert.equal(fx.store.listHandoffs(TASK).length, 1);
  });

  test("a second crash: recovery again pushes the same checkpoint, keeps one handoff, closes the run", async () => {
    const r = await setup();
    await put(r.fx.work, "src/b.ts", "b\n");
    const dying = { ...r.ctx, slots: { ...r.ctx.slots!, destroy: async () => { throw new Error("died before destroy"); } } };
    const first = await recoverCrashedRuns(dying);
    assert.equal(first.outcomes[0]?.action, "failed");
    assert.equal(r.fx.store.listOpenRuns().length, 1);
    const head = (await runGit(["rev-parse", REF], { gitDir: r.fx.project.engineGit })).stdout.toString().trim();
    const again = await recoverCrashedRuns({ ...r.ctx, slots: { list: async () => [], destroy: async () => undefined } });
    assert.equal(again.outcomes[0]?.action, "already-checkpointed");
    assert.equal((await runGit(["rev-parse", REF], { gitDir: r.fx.project.engineGit })).stdout.toString().trim(), head);
    assert.equal(r.fx.store.listOpenRuns().length, 0);
    assert.equal(readAllHandoffs(dossierOf(r)).length, 1);
    assert.equal(r.fx.store.listHandoffs(TASK).length, 1);
  });

  test("a secret in the WIP commit: failed with SECRET_FOUND, nothing pushed, slot kept, run open, a rerun stays stable", async () => {
    const r = await setup();
    await put(r.fx.work, "src/leak.ts", `const v = "${["KILNFAKE", "SECRET_Q7Z1X9"].join("")}";\n`);
    const ctx = { ...r.ctx, pushFor: () => ({ remoteUrl: r.fx.remote, base: r.fx.base, scanner: MARKER }) };
    const first = await recoverCrashedRuns(ctx);
    const o = first.outcomes[0];
    assert.equal(o?.action, "failed");
    assert.equal((o?.error as { code?: string }).code, "SECRET_FOUND");
    const head = (await runGit(["rev-parse", REF], { gitDir: r.fx.project.engineGit })).stdout.toString().trim();
    const remote = await runGit(["rev-parse", "--verify", "--quiet", REF], { gitDir: r.fx.remote, okExitCodes: [1] });
    assert.equal(remote.exitCode, 1, "nothing was pushed");
    assert.deepEqual(r.destroyed, []);
    assert.equal(r.fx.store.listOpenRuns().length, 1);
    const again = await recoverCrashedRuns(ctx);
    assert.equal(again.outcomes[0]?.action, "failed");
    assert.equal((await runGit(["rev-parse", REF], { gitDir: r.fx.project.engineGit })).stdout.toString().trim(), head, "same commit, no second one");
    assert.equal(r.fx.store.listOpenRuns().length, 1);
    assert.equal(r.fx.store.getPushState("proj", REF).pendingPushSha, null);
  });

  test("the crash handoff of a recovery holds no part of the model key, wherever the note is cut", async () => {
    for (const keep of [17, 50, KEY.length]) {
      const r = await setup();
      const run = r.fx.store.listOpenRuns()[0]!;
      r.fx.store.appendEvent({ taskId: TASK, runId: run.id, type: AGENT_EVENT, payload: `${KEY}${"y".repeat(8192 - keep)}` });
      await recoverCrashedRuns({ ...r.ctx, reason: `killed ${KEY}` });
      const h = readAllHandoffs(dossierOf(r))[0]!.handoff;
      const text = JSON.stringify(h);
      assert.equal(h.summary, "run bị ngắt: killed [redacted]");
      assert.match(h.notes.join("\n"), /event stream tail:\n[^]*y{4000}/);
      for (let i = 0; i + 16 <= KEY.length; i++) assert.ok(!text.includes(KEY.slice(i, i + 16)), `a part of the key is left (${keep}, ${i})`);
    }
  });

  test("the event note keeps the end of the stream and says what is missing", async () => {
    const r = await setup();
    const run = r.fx.store.listOpenRuns()[0]!;
    r.fx.store.appendEvent({ taskId: TASK, runId: run.id, type: AGENT_EVENT, payload: `first${"y".repeat(9000)}last` });
    await recoverCrashedRuns(r.ctx);
    const note = readAllHandoffs(dossierOf(r))[0]!.handoff.notes.find((n) => n.startsWith("event stream tail:"))!;
    assert.match(note, /^event stream tail:\n\[cut: \d+ earlier characters\]\ny+last$/);
  });

  test("the run.checkpoint event keeps at most 50 restores and their count", async () => {
    const r = await setup();
    for (let i = 0; i < 60; i++) await put(r.fx.work, `d${i}/CLAUDE.md`, "x\n");
    await recoverCrashedRuns(r.ctx);
    const e = r.fx.store.listEvents(TASK).find((x) => x.type === "run.checkpoint");
    const p = e?.payload as { restores: unknown[]; restoresTotal: number };
    assert.equal(p.restores.length, 50);
    assert.equal(p.restoresTotal, 60);
  });

  test("rebase runs are discarded without a commit", async () => {
    const r = await setup("rebase");
    await put(r.fx.work, "src/b.ts", "b\n");
    const rep = await recoverCrashedRuns(r.ctx);
    assert.equal(rep.outcomes[0]?.action, "discarded");
    const ref = await runGit(["rev-parse", "--verify", "--quiet", REF], { gitDir: r.fx.project.engineGit, okExitCodes: [1] });
    assert.equal(ref.exitCode, 1);
    assert.deepEqual(r.destroyed, ["proj.s1"]);
  });

  test("a run with no recorded assignment is reported; slots nobody claims are listed, not touched", async () => {
    const r = await setup();
    r.fx.store.reserveRun(TASK, "implement");
    const orphan: SlotInfo = { projectId: "proj", slotId: "zz", containers: [], networks: [], volumes: [] };
    const rep = await recoverCrashedRuns({ ...r.ctx, slots: { list: async () => [r.slot, orphan], destroy: async () => undefined } });
    assert.ok(rep.outcomes.some((o) => o.action === "unassigned"));
    assert.deepEqual(rep.orphanSlots, [orphan]);
  });

  // #199: the output paths of a recovered run come from the project file at ITS base, not from whoever runs the recovery.
  const PROJECT = (writable: string): string => `kiln: 1
id: proj
repo: { path: /x, remote: github.com/acme/app, base_branch: main }
commands:
  setup_install: make -f Makefile setup-install
  setup_generate: make -f Makefile setup-generate
  start: make -f Makefile start
  healthcheck: make -f Makefile healthcheck
  verify: scripts/verify
workspace:
  ports: { app: 3000 }
  writable_paths: [${writable}]
agents:
  implement: { runtime: claude, model: claude-sonnet-4-5 }
  evaluate: { runtime: claude, model: claude-opus-4-5 }
  plan: { runtime: claude, model: claude-sonnet-4-5 }
limits: { max_attempts: 3, max_runs: 12, max_infra_retries: 2, stage_timeout_min: 5, run_budget_usd: 1, task_budget_usd: 20 }
knowledge: { index: AGENTS.md }
`;
  const withProject = (writable: string) => ({ "README.md": "r\n", ".kiln": { "project.yaml": PROJECT(writable) } });
  const recovered = async (r: Rec) => {
    await put(r.fx.work, "data/new.txt", "work that must survive\n");
    await put(r.fx.work, "out/report.txt", "output\n");
    const rep = await recoverCrashedRuns(r.ctx);
    assert.deepEqual(rep.outcomes.map((o) => o.action), ["checkpointed"]);
    const head = (await runGit(["rev-parse", REF], { gitDir: r.fx.project.engineGit })).stdout.toString().trim();
    const rec = r.fx.store.listEvents(TASK).filter((e) => e.type === "run.checkpoint").pop()?.payload as { omitted?: { count: number; paths: string[]; unread?: string } };
    return { head, omitted: rec.omitted, tree: await listTree(r.fx.project.engineGit, head) };
  };

  test("a path that is output at the base of the recovered run is left out of its WIP commit, and the event says so", async () => {
    const out = await recovered(await setup("implement", withProject("out")));
    assert.ok(out.tree.includes("data/new.txt") && !out.tree.includes("out/report.txt"));
    assert.deepEqual(out.omitted, { count: 1, paths: ["out/report.txt"] });
  });

  test("a path that is source at the base of the recovered run is committed, though another base calls it output: nothing is lost", async () => {
    // The two runs have bases that differ in writable_paths: `out` is output at the first, source at the second. The recovery follows the base of the run it saves.
    const out = await recovered(await setup("implement", withProject("elsewhere")));
    assert.ok(out.tree.includes("data/new.txt") && out.tree.includes("out/report.txt"), "both are source at this base: both are committed");
    assert.deepEqual(out.omitted, { count: 0, paths: [] });
  });

  test("a project file that cannot be read leaves nothing out and the event says why", async () => {
    for (const files of [undefined, { "README.md": "r\n", ".kiln": { "project.yaml": "kiln: 1\nthis: [is not a project\n" } }]) {
      const out = await recovered(await setup("implement", files));
      assert.ok(out.tree.includes("data/new.txt") && out.tree.includes("out/report.txt"), "nothing is lost");
      assert.equal(out.omitted?.count, 0);
      assert.match(out.omitted?.unread ?? "", /project\.yaml/);
    }
  });

  // Run 2 and later: `assignedSha` is a checkpoint of the agent, which can have changed `.kiln/project.yaml`. The base of the task decides.
  const run2 = (agentFile: string | undefined, record: boolean) => async (fx: Fx): Promise<Partial<Assignment>> => {
    const files = agentFile === undefined ? withProject("out") : { ...withProject("out"), ".kiln": { "project.yaml": agentFile } };
    const c2 = await commitFiles(fx.project.engineGit, files, { parent: fx.base, branch: "kiln/proj-1", date: "2026-01-02T00:00:00Z" });
    await wgit(fx.work, ["fetch", "--quiet", fx.project.engineGit, "kiln/proj-1"]);
    await wgit(fx.work, ["reset", "--quiet", "--hard", c2]);
    return { assignedSha: c2, ...(record ? { baseSha: fx.base } : {}) };
  };

  for (const record of [true, false]) {
    test(`run 2: the checkpoint of the agent added a path and removed one in the project file: the list of the base counts (${record ? "base recorded" : "merge base with the base branch"})`, async () => {
      const agent = PROJECT("data");
      const out = await recovered(await setup("implement", withProject("out"), run2(agent, record)));
      assert.ok(out.tree.includes("data/new.txt") && !out.tree.includes("out/report.txt"), "out is output at the base; data is source there");
      assert.deepEqual(out.omitted, { count: 1, paths: ["out/report.txt"] });
    });
  }

  test("run 2: the project file at the base cannot be read, the agent's checkpoint holds a valid one: nothing is left out", async () => {
    const bad = { "README.md": "r\n", ".kiln": { "project.yaml": "kiln: 1\nthis: [is not a project\n" } };
    const out = await recovered(await setup("implement", bad, run2(PROJECT("out"), true)));
    assert.ok(out.tree.includes("data/new.txt") && out.tree.includes("out/report.txt"), "nothing is lost");
    assert.equal(out.omitted?.count, 0);
    assert.match(out.omitted?.unread ?? "", /project\.yaml/);
  });

  test("run 2 without a recorded base and without a merge base: nothing is left out and the event says the base is not known", async () => {
    const r = await setup("implement", withProject("out"), run2(PROJECT("out"), false));
    const lone = await commitFiles(r.fx.project.engineGit, withProject("out"), { date: "2026-01-03T00:00:00Z" });
    const out = await recovered({ ...r, ctx: { ...r.ctx, pushFor: () => ({ remoteUrl: r.fx.remote, base: lone, scanner: CLEAN }) } });
    assert.ok(out.tree.includes("out/report.txt"), "nothing is lost");
    assert.equal(out.omitted?.unread, "the base of the task is not known (no merge base with the base branch)");
  });
});
