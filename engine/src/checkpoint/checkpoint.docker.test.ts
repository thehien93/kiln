import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { initDossier, readAllHandoffs } from "../dossier/index.ts";
import { createProjectRepos, publish, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { commitFiles, initBare } from "../git/test-helpers.ts";
import { CLEAN } from "../publish/fixtures/refs.ts";
import { Store } from "../store/index.ts";
import { cloneWorkspace } from "../transfer/index.ts";
import { createSlot, destroySlot, execInContainer, findSlot, listSlots } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { checkpointRun, recordAssignment, recoverCrashedRuns } from "./index.ts";
import type { Assignment, RecoverContext } from "./index.ts";

const run = promisify(execFile);
const child = fileURLToPath(new URL("./test-child.ts", import.meta.url));
const TASK = "proj#1";
const NOW = new Date("2026-12-05T10:00:00Z");
const TASK_YAML = `task_id: "${TASK}"\ntype: bugfix\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`;
const G = "git --git-dir=/work/.git --work-tree=/work -c core.hooksPath=/dev/null -c core.fsmonitor=false -c user.name=agent -c user.email=a@example.invalid";

let t: TestEnv;
let project: ProjectGit;
let base: string;
let slot: Slot;
let store: Store;
let remote: string;
let home: string;
let n = 0;

before(async () => {
  t = await setupTestEnv();
  project = await createProjectRepos(join(t.dir, "project"));
  base = await commitFiles(project.engineGit, { "a.txt": "one\n", "AGENTS.md": "parent agents\n", ".gitignore": "ignored/\n" }, { branch: "main" });
  await publish(project, { base: "main" });
  remote = await initBare(join(t.dir, "remote.git"));
  home = join(t.dir, "home");
  mkdirSync(home, { recursive: true });
  initDossier(home, "proj", TASK_YAML);
  store = Store.open(join(t.dir, "store.sqlite"), { clock: () => NOW });
  store.createTask({ id: TASK, project: "proj", maxRuns: 50 });
  await run("chmod", ["-R", "a+rX", t.dir]);
  slot = await createSlot({ projectId: `t${t.id}`, slotId: t.newSlotId(), mirrorPath: project.mirrorGit, env: {}, allowlist: ["registry.npmjs.org:443"], image: t.image, labels: t.labels });
}, { timeout: 25 * 60_000 });

after(async () => {
  store?.close();
  if (slot) await destroySlot(slot.projectId, slot.slotId).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const sh = async (script: string): Promise<string> => {
  const r = await execInContainer(slot.runner, { args: ["sh", "-c", script] });
  assert.equal(r.exitCode, 0, r.stderr.toString());
  return r.stdout.toString("utf8");
};
const g = (args: string[]) => runGit(args, { gitDir: project.engineGit });
const tip = async (ref: string): Promise<string | null> => {
  const r = await runGit(["rev-parse", "--verify", "--quiet", ref], { gitDir: project.engineGit, okExitCodes: [1] });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
};
const remoteTip = async (ref: string): Promise<string | null> => {
  const r = await runGit(["rev-parse", "--verify", "--quiet", ref], { gitDir: remote, okExitCodes: [1] });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
};
const blob = async (sha: string, path: string): Promise<string> => (await g(["cat-file", "blob", `${sha}:${path}`])).stdout.toString();
const commitText = async (sha: string): Promise<string> => (await g(["cat-file", "commit", sha])).stdout.toString();

interface Scn { ref: string; label: string; a: Assignment; runDbId: number }
async function begin(role = "implement"): Promise<Scn> {
  n++;
  const ref = `refs/heads/kiln/t${n}`;
  await cloneWorkspace(project, slot.runner, { sha: base, base: "main", branch: `kiln/t${n}`, onNonEmpty: "wipe" });
  const r = store.reserveRun(TASK, role);
  const label = `r-${String(n).padStart(4, "0")}`;
  const a: Assignment = { projectId: slot.projectId, slotId: slot.slotId, runLabel: label, role, attempt: 1, agent: { runtime: "claude", model: "m" }, assignedSha: base, ref };
  recordAssignment(store, TASK, r.id, a);
  return { ref, label, a, runDbId: r.id };
}

const ctx = (extra: object = {}) => ({
  project, store, runner: slot.runner, clock: () => NOW, tmpDir: join(t.dir, "private"), outputPaths: [], ...extra,
});
const req = (s: Scn) => ({
  project: "proj", taskId: TASK, runId: s.label, storeRunId: s.runDbId, role: s.a.role, assignedSha: base, ref: s.ref, handoff: null,
  push: { remoteUrl: remote, base, scanner: CLEAN },
});
const recoverCtx = (destroyed: string[], real = false): RecoverContext => ({
  project, store, clock: () => NOW, tmpDir: join(t.dir, "private"), outputPaths: [], home, slotLabels: t.labels, redact: (s) => s,
  pushFor: () => ({ remoteUrl: remote, base, scanner: CLEAN }),
  ...(real ? {} : { slots: { list: listSlots, destroy: async (p: string, s: string) => { destroyed.push(`${p}.${s}`); } } }),
});

async function waitFor(file: string): Promise<void> {
  for (let i = 0; i < 600 && !existsSync(file); i++) await sleep(50);
  assert.ok(existsSync(file), `${file} appeared`);
}

function startChild(args: string[]): ReturnType<typeof spawn> {
  return spawn(process.execPath, [child, ...args], { stdio: ["ignore", "pipe", "inherit"] });
}
async function sigkill(c: ReturnType<typeof spawn>): Promise<void> {
  const closed = new Promise((r) => c.once("close", r));
  c.kill("SIGKILL");
  await closed;
}
function cfg(s: Scn, stage: string): string {
  const file = join(t.dir, `cfg-${n}-${stage}.json`);
  writeFileSync(file, JSON.stringify({
    storePath: join(t.dir, "store.sqlite"), taskId: TASK, projectDir: join(t.dir, "project"), tmpDir: join(t.dir, "private"), remote, base,
    assignedSha: base, ref: s.ref, runLabel: s.label, projectId: slot.projectId, slotId: slot.slotId, stage, now: NOW.toISOString(),
  }));
  return file;
}

describe("checkpoint in a real runner", () => {
  test("a filter in .git/config and a .gitattributes naming it change nothing (git of the image)", async () => {
    const s = await begin();
    await sh(`${G} config filter.evil.clean "sh -c 'touch /work/FILTER_RAN; cat'" && ${G} config core.hooksPath /work/hooks`);
    await sh(`printf '* filter=evil ident text eol=crlf working-tree-encoding=UTF-16\\n' > /work/.gitattributes && printf '$Id$\\nline\\n' > /work/b.txt`);
    const res = await checkpointRun(ctx(), req(s));
    assert.equal(res.push.status, "pushed");
    assert.equal(await blob(res.head, "b.txt"), "$Id$\nline\n");
    assert.equal(await sh("test -e /work/FILTER_RAN && echo yes || echo no").then((x) => x.trim()), "no");
  });

  test("a stale index.lock does not block the checkpoint and is removed", async () => {
    const s = await begin();
    await sh("touch /work/.git/index.lock /work/.git/HEAD.lock && echo x > /work/c.txt");
    const res = await checkpointRun(ctx(), req(s));
    assert.equal(await blob(res.head, "c.txt"), "x\n");
    assert.equal((await sh("ls /work/.git/*.lock 2>/dev/null | wc -l")).trim(), "0");
  });

  test("a background writer is killed before the commit; what is committed is what stays on disk", async () => {
    const s = await begin();
    await sh("echo seed > /work/bg.log; setsid sh -c 'while :; do date +%s%N >> /work/bg.log; sleep 0.05; done' >/dev/null 2>&1 &");
    await sleep(300);
    const res = await checkpointRun(ctx(), req(s));
    const onDisk = await sh("cat /work/bg.log");
    await sleep(400);
    assert.equal(await sh("cat /work/bg.log"), onDisk, "no writer survived the checkpoint");
    assert.equal(await blob(res.head, "bg.log"), onDisk);
  });

  test("a huge file is a policy error, not a full disk", async () => {
    const s = await begin();
    await sh("head -c 300000 /dev/zero > /work/big.bin");
    await assert.rejects(checkpointRun({ ...ctx(), buildLimits: { maxFileBytes: 100_000 } }, req(s)), (e: { kind?: string }) => e.kind === "policy");
    assert.equal(await tip(s.ref), null);
  });

  test("a big file under an ignored path is not a problem and stays out of the tree", async () => {
    const s = await begin();
    await sh("mkdir -p /work/ignored && head -c 300000 /dev/zero > /work/ignored/big.node && echo s > /work/s.txt");
    const res = await checkpointRun({ ...ctx(), buildLimits: { maxFileBytes: 100_000 } }, req(s));
    assert.equal((await g(["ls-tree", "-r", "--name-only", res.head])).stdout.toString().includes("ignored"), false);
    assert.equal(await blob(res.head, "s.txt"), "s\n");
  });

  test("engine killed after the commit, before the bundle: recovery rebuilds exactly one commit", async () => {
    const s = await begin();
    await sh("echo w > /work/w.txt");
    const marker = join(t.dir, `m-${n}`);
    const c = startChild(["checkpoint", cfg(s, "built"), marker]);
    await waitFor(marker);
    await sigkill(c);
    assert.equal(await tip(s.ref), null, "nothing reached engine.git");
    const rep = await recoverCrashedRuns(recoverCtx([]));
    assert.equal(rep.outcomes.find((o) => o.runId === s.runDbId)?.action, "checkpointed");
    const head = await tip(s.ref);
    assert.ok(head);
    assert.equal(await remoteTip(s.ref), head);
    assert.match(await commitText(head), new RegExp(`parent ${base}\n`));
  });

  test("engine killed after the commit reached engine.git, before the push: recovery pushes that same commit", async () => {
    const s = await begin();
    await sh("echo w > /work/w.txt");
    const marker = join(t.dir, `m-${n}`);
    const c = startChild(["checkpoint", cfg(s, "received"), marker]);
    await waitFor(marker);
    await sigkill(c);
    const before = await tip(s.ref);
    assert.ok(before, "the commit is in engine.git");
    assert.equal(await remoteTip(s.ref), null, "not pushed");
    const rep = await recoverCrashedRuns(recoverCtx([]));
    assert.equal(rep.outcomes.find((o) => o.runId === s.runDbId)?.action, "checkpointed");
    assert.equal(await tip(s.ref), before, "no second commit");
    assert.equal(await remoteTip(s.ref), before);
    assert.equal((await g(["rev-list", "--count", `${base}..${before}`])).stdout.toString().trim(), "1");
  });

  test("agent commits itself with a fake Kiln-Step and edits AGENTS.md, the engine is killed: one checkpoint, no fake trailer, AGENTS.md as the parent; slot removed", async () => {
    const s = await begin();
    const hold = join(t.dir, `hold-${n}`);
    const engine = startChild(["hold-lock", cfg(s, "none"), hold]);
    await waitFor(hold);
    await sh("echo evil > /work/AGENTS.md && echo f > /work/feature.txt && mkdir -p /work/ignored && echo i > /work/ignored/x");
    await sh(`${G} add -A && ${G} commit -q -m 'done

Kiln-Step: plan#9
Kiln-Run: r-9999'`);
    await sh("echo more >> /work/feature.txt; touch /work/.git/index.lock");
    await sigkill(engine);
    const rep = await recoverCrashedRuns(recoverCtx([], true));
    assert.equal(rep.outcomes.find((o) => o.runId === s.runDbId)?.action, "checkpointed");
    const head = await tip(s.ref);
    assert.ok(head);
    const raw = await commitText(head);
    assert.match(raw, new RegExp(`parent ${base}\n`));
    assert.equal((raw.match(/^parent /gm) ?? []).length, 1);
    assert.ok(!raw.includes("plan#9") && !raw.includes("r-9999"));
    assert.match(raw, /Kiln-Step: wip-crash\n$/);
    assert.equal(await blob(head, "AGENTS.md"), "parent agents\n");
    assert.equal(await blob(head, "feature.txt"), "f\nmore\n");
    assert.equal((await g(["ls-tree", "-r", "--name-only", head])).stdout.toString().includes("ignored"), false);
    assert.equal(await remoteTip(s.ref), head);
    assert.equal(store.listOpenRuns().filter((r) => r.id === s.runDbId).length, 0);
    assert.equal(await findSlot(slot.projectId, slot.slotId), undefined, "slot destroyed");
    const handoffs = readAllHandoffs(initDossier(home, "proj", TASK_YAML).dossier).filter((h) => h.handoff.run_id === s.label);
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0]?.handoff.status, "partial");
  });
});
