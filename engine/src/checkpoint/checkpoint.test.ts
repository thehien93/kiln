import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { Handoff } from "../contract/index.ts";
import { runGit } from "../git/index.ts";
import { cleanup } from "../git/test-helpers.ts";
import { readCheckpointRecord } from "./assignment.ts";
import { CheckpointError, checkpointRun, isPolicyError } from "./index.ts";
import { BASE_FILES, REF, RUN, TASK, listTree, makeFx, put, show, wgit } from "./test-fixtures.ts";
import type { Fx } from "./test-fixtures.ts";

const dirs: string[] = [];
const stores: Fx["store"][] = [];
after(async () => {
  for (const s of stores) s.close();
  await cleanup(...dirs);
});
async function fx(files?: Parameters<typeof makeFx>[0]): Promise<Fx> {
  const f = await makeFx(files);
  dirs.push(f.dir);
  stores.push(f.store);
  return f;
}

function handoff(over: Partial<Handoff> = {}): Handoff {
  return {
    task_id: TASK, run_id: RUN, stage: "implement", attempt: 1, agent: { runtime: "claude", model: "m" }, status: "done",
    summary: "s", completed_steps: ["plan#2", "plan#3"], next_steps: [], files_touched: [], decisions: [], dead_ends: [], notes: [],
    open_questions: [], blocker: null, verify_ref: null, context_pointers: [], ...over,
  };
}

async function remoteHead(f: Fx): Promise<string | null> {
  const r = await runGit(["rev-parse", "--verify", "--quiet", REF], { gitDir: f.remote, okExitCodes: [1] });
  return r.exitCode === 0 ? r.stdout.toString("utf8").trim() : null;
}

const message = async (f: Fx, sha: string): Promise<string> => (await runGit(["cat-file", "commit", sha], { gitDir: f.project.engineGit })).stdout.toString("utf8");

describe("checkpoint commit", () => {
  test("folds the agent's own commits into one commit on the assigned parent; no fake trailer; H8a restores AGENTS.md", async () => {
    const f = await fx();
    await put(f.work, "src/b.ts", "two\n");
    await put(f.work, "AGENTS.md", "evil instructions\n");
    await wgit(f.work, ["add", "-A"]);
    await wgit(f.work, ["commit", "--quiet", "-m", "done\n\nKiln-Step: plan#9, plan#8\nKiln-Run: r-9999\nKiln-Task: other#1"]);
    await put(f.work, "src/c.ts", "three\n");
    await put(f.work, "ignored/x.txt", "x");
    await put(f.work, "debug.log", "x");
    await put(f.work, "pkg/CLAUDE.md", "nested\n");
    await put(f.work, ".claude/settings.json", "{}");
    const res = await checkpointRun(f.ctx, f.req({ handoff: handoff() }));
    assert.equal(res.push.status, "pushed");
    assert.equal(res.reused, false);
    const raw = await message(f, res.head);
    assert.match(raw, new RegExp(`^tree [0-9a-f]{40}\nparent ${f.base}\n`));
    assert.equal((raw.match(/^parent /gm) ?? []).length, 1);
    assert.equal(raw.slice(raw.indexOf("\n\n") + 2), `kiln: checkpoint ${RUN}\n\nKiln-Task: ${TASK}\nKiln-Run: ${RUN}\nKiln-Step: plan#2, plan#3\n`);
    assert.ok(!raw.includes("r-9999") && !raw.includes("plan#9") && !raw.includes("other#1"));
    assert.match(raw, /author Kiln <kiln@users.noreply.invalid> 1796464800 \+0000/);
    assert.match(raw, /committer Kiln <kiln@users.noreply.invalid> 1796464800 \+0000/);
    const g = f.project.engineGit;
    assert.equal(await show(g, res.head, "AGENTS.md"), "parent agents\n");
    assert.equal(await show(g, res.head, "src/b.ts"), "two\n");
    assert.equal(await show(g, res.head, "src/c.ts"), "three\n");
    assert.deepEqual((await listTree(g, res.head)).filter((p) => /ignored|log|CLAUDE|\.claude/.test(p)), []);
    assert.deepEqual(res.restores.map((r) => `${r.action}:${r.path}`).sort(), ["removed:.claude/settings.json", "removed:pkg/CLAUDE.md", "restored:AGENTS.md"]);
    assert.equal(await remoteHead(f), res.head);
  });

  test("kills before any git command, then removes stale lock files of the workspace", async () => {
    const f = await fx();
    await put(f.work, ".git/index.lock", "");
    await put(f.work, ".git/refs/heads/x.lock", "");
    await put(f.work, "src/b.ts", "two\n");
    await checkpointRun(f.ctx, f.req());
    assert.equal(f.killed.length, 1);
    assert.equal(f.killed[0], 0, "no command ran before the kill");
    assert.ok(!existsSync(join(f.work, ".git/index.lock")));
    assert.ok(!existsSync(join(f.work, ".git/refs/heads/x.lock")));
  });

  test("a clean tree is still folded onto the parent: one commit, Kiln-Step wip-crash", async () => {
    const f = await fx();
    await put(f.work, "src/b.ts", "two\n");
    await wgit(f.work, ["add", "-A"]);
    await wgit(f.work, ["commit", "--quiet", "-m", "agent commit"]);
    const res = await checkpointRun(f.ctx, f.req());
    assert.deepEqual(res.steps, ["wip-crash"]);
    assert.match(await message(f, res.head), /Kiln-Step: wip-crash\n$/);
    assert.equal(await show(f.project.engineGit, res.head, "src/b.ts"), "two\n");
  });

  test("an unchanged workspace gives an empty checkpoint commit on the parent", async () => {
    const f = await fx();
    const res = await checkpointRun(f.ctx, f.req());
    const g = f.project.engineGit;
    assert.equal((await runGit(["rev-parse", `${res.head}^{tree}`, `${f.base}^{tree}`], { gitDir: g })).stdout.toString().split("\n")[0], (await runGit(["rev-parse", `${f.base}^{tree}`], { gitDir: g })).stdout.toString().trim());
    assert.deepEqual(res.changed, []);
  });

  test("H8a at the index level: deleted, replaced by a directory, case variants and a nested repo", async () => {
    const f = await fx({ ...{ "README.md": "r\n" }, "AGENTS.md": "p\n", ".claude": { "settings.json": "{\"p\":1}" }, docs: { "CLAUDE.md": "dp\n" } });
    await rm(join(f.work, "AGENTS.md"));
    await rm(join(f.work, ".claude"), { recursive: true });
    await writeFile(join(f.work, ".claude"), "now a file");
    await mkdir(join(f.work, "docs/CLAUDE.md.d"), { recursive: true });
    await put(f.work, "docs/CLAUDE.md", "edited\n");
    await put(f.work, "agents.md", "lower\n");
    await put(f.work, "x/.mcp.json", "{}");
    await mkdir(join(f.work, "nested"), { recursive: true });
    await runGit(["init", "--quiet", "nested"], { cwd: f.work });
    await wgit(join(f.work, "nested"), ["commit", "--quiet", "--allow-empty", "-m", "n"]);
    await put(f.work, "keep.txt", "k\n");
    const res = await checkpointRun(f.ctx, f.req());
    const g = f.project.engineGit;
    assert.equal(await show(g, res.head, "AGENTS.md"), "p\n");
    assert.equal(await show(g, res.head, ".claude/settings.json"), "{\"p\":1}");
    assert.equal(await show(g, res.head, "docs/CLAUDE.md"), "dp\n");
    assert.deepEqual((await listTree(g, res.head)).sort(), [".claude/settings.json", "AGENTS.md", "README.md", "docs/CLAUDE.md", "keep.txt"]);
    assert.ok(res.restores.some((r) => r.reason === "gitlink" && r.path === "nested"));
    assert.deepEqual(res.changed, ["keep.txt"]);
  });

  test("a filter in the workspace .git/config and a .gitattributes naming it change nothing", async () => {
    const f = await fx();
    const marker = join(f.dir, "filter-ran");
    await wgit(f.work, ["config", "filter.evil.clean", `sh -c 'touch ${marker}; cat'`]);
    await wgit(f.work, ["config", "core.worktree", "/nonexistent"]);
    await wgit(f.work, ["config", "core.hooksPath", join(f.dir, "hooks")]);
    await put(f.work, ".gitattributes", "* filter=evil ident text eol=crlf working-tree-encoding=UTF-16\n");
    await put(f.work, "src/b.ts", "$Id$\nline\n");
    await put(f.work, ".git/info/alternates", "/nonexistent\n");
    const res = await checkpointRun(f.ctx, f.req());
    assert.ok(!existsSync(marker), "the clean filter never ran");
    assert.equal(await show(f.project.engineGit, res.head, "src/b.ts"), "$Id$\nline\n");
  });

  test("the workspace's own .git is never used: a broken index and HEAD do not matter", async () => {
    const f = await fx();
    await writeFile(join(f.work, ".git/index"), "garbage");
    await writeFile(join(f.work, ".git/HEAD"), "ref: refs/heads/nothing\n");
    await put(f.work, "src/b.ts", "two\n");
    const res = await checkpointRun(f.ctx, f.req());
    assert.equal(await show(f.project.engineGit, res.head, "src/b.ts"), "two\n");
  });

  test("a symlink is committed as a link, never followed", async () => {
    const f = await fx();
    await symlink("/etc/passwd", join(f.work, "link"));
    const res = await checkpointRun(f.ctx, f.req());
    assert.equal(await show(f.project.engineGit, res.head, "link"), "/etc/passwd");
    assert.equal((await runGit(["ls-tree", res.head, "link"], { gitDir: f.project.engineGit })).stdout.toString().split(" ")[0], "120000");
  });

  test("a file over the size limit is a policy error before git add", async () => {
    const f = await fx();
    await put(f.work, "big.bin", Buffer.alloc(5000));
    await assert.rejects(checkpointRun({ ...f.ctx, buildLimits: { maxFileBytes: 1000 } }, f.req()), (e) => e instanceof CheckpointError && e.code === "WORKSPACE_TOO_LARGE" && isPolicyError(e));
    assert.equal(await remoteHead(f), null);
  });

  test("the size guard counts only what git would add: a big ignored file is fine and stays out; an un-ignored one is refused", async () => {
    const f = await fx({ ...BASE_FILES, ".gitignore": "node_modules/\n" });
    await put(f.work, "node_modules/native/big.node", Buffer.alloc(5000));
    await put(f.work, "src/b.ts", "two\n");
    const res = await checkpointRun({ ...f.ctx, buildLimits: { maxFileBytes: 1000 } }, f.req());
    assert.deepEqual((await listTree(f.project.engineGit, res.head)).filter((p) => p.includes("node_modules")), []);
    assert.equal(await show(f.project.engineGit, res.head, "src/b.ts"), "two\n");
  });

  test("a tracked file that grew over the limit is refused too", async () => {
    const f = await fx();
    await put(f.work, "README.md", Buffer.alloc(5000));
    await assert.rejects(checkpointRun({ ...f.ctx, buildLimits: { maxFileBytes: 1000 } }, f.req()), (e) => e instanceof CheckpointError && e.code === "WORKSPACE_TOO_LARGE");
  });

  test("a path the guardrail matcher cannot judge is dropped with its own reason, not as an instruction file", async () => {
    const f = await fx();
    await put(f.work, "a\\b.txt", "x\n");
    await put(f.work, "src/ok.ts", "ok\n");
    const res = await checkpointRun(f.ctx, f.req());
    assert.deepEqual(res.restores, [{ path: "a\\b.txt", action: "removed", reason: "unsafe-path" }]);
    assert.deepEqual(res.changed, ["src/ok.ts"]);
  });

  test("an unreadable file makes git add fail: policy error", async () => {
    if (process.getuid?.() === 0) return;
    const f = await fx();
    await put(f.work, "secret.txt", "x");
    await chmod(join(f.work, "secret.txt"), 0o000);
    await assert.rejects(checkpointRun(f.ctx, f.req()), (e) => e instanceof CheckpointError && e.code === "WORKSPACE_ADD_FAILED" && isPolicyError(e));
  });
});

describe("beforePush", () => {
  test("is called with the commit before anything is pushed; a throw stops the push and leaves the commit at the ref", async () => {
    const f = await fx();
    await put(f.work, "src/b.ts", "two\n");
    let seen: string | undefined;
    let remoteAtCall: string | null | undefined;
    await assert.rejects(
      checkpointRun(f.ctx, f.req({ handoff: handoff(), beforePush: async (head) => { seen = head; remoteAtCall = await remoteHead(f); throw new Error("refused by the caller"); } })),
      /refused by the caller/,
    );
    assert.equal(remoteAtCall, null, "nothing was on the remote when the hook ran");
    assert.equal(await remoteHead(f), null, "and nothing after the throw");
    const tip = (await runGit(["rev-parse", REF], { gitDir: f.project.engineGit })).stdout.toString("utf8").trim();
    assert.equal(tip, seen, "the commit the hook saw is at the ref");
    assert.equal(readCheckpointRecord(f.store, TASK, tip)?.commit, tip, "its record is already written: a caller that drops the commit must not rely on there being none");
  });

  test("without a hook the push happens as before", async () => {
    const f = await fx();
    await put(f.work, "src/b.ts", "two\n");
    const res = await checkpointRun(f.ctx, f.req({ handoff: handoff() }));
    assert.equal(await remoteHead(f), res.head);
  });
});

describe("request checks", () => {
  test("only plan and implement runs are checkpointed", async () => {
    const f = await fx();
    for (const role of ["rebase", "evaluate"]) {
      await assert.rejects(checkpointRun(f.ctx, f.req({ role })), (e) => e instanceof CheckpointError && e.code === "UNSUPPORTED_ROLE");
    }
    assert.equal(f.killed.length, 0);
  });

  test("a step id that could forge a trailer is refused", async () => {
    const f = await fx();
    for (const bad of ["plan#1\nKiln-Run: x", "a, b", "x:y", ""]) {
      await assert.rejects(checkpointRun(f.ctx, f.req({ handoff: handoff({ completed_steps: [bad] }) })), (e) => e instanceof CheckpointError && e.code === "BAD_STEP_ID");
    }
    assert.equal(f.killed.length, 0);
  });

  test("a run that declared no step has no Kiln-Step trailer", async () => {
    const f = await fx();
    const res = await checkpointRun(f.ctx, f.req({ handoff: handoff({ completed_steps: [] }) }));
    const raw = await message(f, res.head);
    assert.ok(!raw.includes("Kiln-Step"));
    assert.match(raw, new RegExp(`Kiln-Run: ${RUN}\n$`));
  });

  test("a handoff of another run is refused", async () => {
    const f = await fx();
    await assert.rejects(checkpointRun(f.ctx, f.req({ handoff: handoff({ run_id: "r-0002" }) })), (e) => e instanceof CheckpointError && e.code === "BAD_REQUEST");
  });
});

describe("repeat after a crash", () => {
  test("a checkpoint already in engine.git is not built again; the push still happens", async () => {
    const f = await fx();
    await put(f.work, "src/b.ts", "two\n");
    let first = "";
    await assert.rejects(checkpointRun({ ...f.ctx, onStage: (s) => { if (s === "received") { first = String(f.killed.length); throw new Error("engine died"); } } }, f.req()));
    assert.equal(first, "1");
    assert.equal(await remoteHead(f), null, "died before the push");
    const head = (await runGit(["rev-parse", REF], { gitDir: f.project.engineGit })).stdout.toString().trim();
    const calls = f.runner.calls.length;
    const res = await checkpointRun(f.ctx, f.req());
    assert.equal(res.reused, true);
    assert.equal(res.head, head);
    assert.equal(res.push.status, "pushed");
    assert.equal(await remoteHead(f), head);
    assert.ok(!f.runner.calls.slice(calls).some((c) => c.includes("commit-tree")), "no second commit was made");
    assert.deepEqual(res.restores, []);
    const again = await checkpointRun(f.ctx, f.req());
    assert.equal(again.push.status, "unchanged");
    assert.equal(again.head, head);
  });

  test("a died-before-bundle build is rebuilt from the workspace", async () => {
    const f = await fx();
    await put(f.work, "src/b.ts", "two\n");
    await assert.rejects(checkpointRun({ ...f.ctx, onStage: (s) => { if (s === "built") throw new Error("engine died"); } }, f.req()));
    const res = await checkpointRun(f.ctx, f.req());
    assert.equal(res.reused, false);
    assert.equal(res.push.status, "pushed");
    assert.equal(await show(f.project.engineGit, res.head, "src/b.ts"), "two\n");
  });

  test("a branch that holds something else is BRANCH_MOVED and nothing changes", async () => {
    const f = await fx();
    await put(f.work, "src/b.ts", "two\n");
    const other = (await runGit(["commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "foreign"], { gitDir: f.project.engineGit, env: { GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "x@y.z", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@y.z" } })).stdout.toString().trim();
    await runGit(["update-ref", REF, other], { gitDir: f.project.engineGit });
    await assert.rejects(checkpointRun(f.ctx, f.req()), (e) => e instanceof CheckpointError && e.code === "BRANCH_MOVED");
    assert.equal((await runGit(["rev-parse", REF], { gitDir: f.project.engineGit })).stdout.toString().trim(), other);
  });
});

describe("push results are returned", () => {
  test("foreign: the remote branch is not ours", async () => {
    const f = await fx();
    await runGit(["fetch", "--quiet", f.project.engineGit, `${f.base}:refs/heads/kiln/proj-1`], { gitDir: f.remote });
    f.store.beginPush("proj", REF, f.base);
    f.store.promotePush("proj", REF);
    await runGit(["update-ref", REF, (await runGit(["commit-tree", `${f.base}^{tree}`, "-m", "human"], { gitDir: f.remote, env: { GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "x@y.z", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@y.z" } })).stdout.toString().trim()], { gitDir: f.remote });
    const res = await checkpointRun(f.ctx, f.req());
    assert.equal(res.push.status, "foreign");
  });
});
