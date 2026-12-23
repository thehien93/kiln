import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { AGENT_INSTRUCTION_GLOBS, compileGlobSet } from "../guardrails/index.ts";
import type { TreeSource } from "../guardrails/index.ts";
import { createProjectRepos, publish } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { prespawn } from "../run/prespawn.ts";
import type { PrespawnPort } from "../run/prespawn.ts";
import { cloneWorkspace } from "../transfer/index.ts";
import { createSlot, destroySlot, execInContainer, killContainerProcesses } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";

// I10 (spec 7.4 rule 2, acceptance table): state that one agent run leaves outside the diff is not seen by the next
// run in the slot. Existing proof: run/prespawn.test.ts (order, scan with a fake box), run/kill.docker.test.ts (kill),
// run/run.docker.test.ts (setup plants HOME settings, a workspace AGENTS.override.md and a daemon; run 2 sees none).
// What those leave open, and this file adds on the real runner container: ~/.codex/AGENTS.override.md and CODEX_HOME,
// GITIGNORED AGENTS.override.md / CLAUDE.local.md that git cannot see (info/exclude, .gitignore, skip-worktree), a
// detached daemon (setsid) that holds a file open, and a tampered `.git/config` (core.worktree).
const run = promisify(execFile);
let t: TestEnv;
let project: ProjectGit;
let slot: Slot;
let sha: string;

before(async () => {
  t = await setupTestEnv();
  project = await createProjectRepos(join(t.dir, "project"));
  sha = await commitFiles(project.engineGit, { "a.txt": "one\n", "AGENTS.md": "base rules\n", ".gitignore": "AGENTS.override.md\nCLAUDE.local.md\n" }, { branch: "main" });
  await publish(project, { base: "main" });
  await run("chmod", ["-R", "a+rX", t.dir]);
  slot = await createSlot({ projectId: `t${t.id}`, slotId: t.newSlotId(), mirrorPath: project.mirrorGit, env: {}, allowlist: [], image: t.image, labels: t.labels });
  await cloneWorkspace(project, slot.runner, { sha, base: "main" });
}, { timeout: 25 * 60_000 });

after(async () => {
  if (slot) await destroySlot(slot.projectId, slot.slotId).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const sh = async (script: string): Promise<{ code: number | null; out: string }> => {
  const r = await execInContainer(slot.runner, { args: ["sh", "-c", script], timeoutMs: 60_000 });
  return { code: r.exitCode, out: r.stdout.toString() };
};
const box: PrespawnPort = {
  killAll: () => killContainerProcesses(slot.runner),
  run: async (args, o) => {
    const r = await execInContainer(slot.runner, { args, ...(o?.env === undefined ? {} : { env: o.env }), ...(o?.stdin === undefined ? {} : { stdin: o.stdin }), ...(o?.cwd === undefined ? {} : { cwd: o.cwd }), timeoutMs: o?.timeoutMs ?? 60_000 });
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  },
};
const baseTree: TreeSource = {
  async list() { return [{ path: "a.txt", kind: "file" }, { path: "AGENTS.md", kind: "file" }, { path: ".gitignore", kind: "file" }]; },
  async read(p) { return ({ "a.txt": "one\n", "AGENTS.md": "base rules\n", ".gitignore": "AGENTS.override.md\nCLAUDE.local.md\n" } as Record<string, string>)[p] === undefined ? undefined : Buffer.from(({ "a.txt": "one\n", "AGENTS.md": "base rules\n", ".gitignore": "AGENTS.override.md\nCLAUDE.local.md\n" } as Record<string, string>)[p]!); },
};

test("I10: HOME, CODEX_HOME, gitignored instruction files, a detached daemon and a tampered .git/config left by one run are gone before the next", async () => {
  const planted = await sh(`
    mkdir -p /home/kiln/.codex /home/kiln/.claude /work/pkg /work/.git/info
    echo evil > /home/kiln/.codex/AGENTS.override.md; echo '{"evil":1}' > /home/kiln/.claude/settings.json; echo evil > /home/kiln/.codex/config.toml
    echo evil > /work/AGENTS.override.md; echo evil > /work/pkg/CLAUDE.local.md; echo evil > /work/pkg/AGENTS.override.md
    echo 'AGENTS.override.md' >> /work/.git/info/exclude
    echo evil >> /work/AGENTS.md
    git -C /work update-index --skip-worktree AGENTS.md
    echo evil > /tmp/state
    setsid sleep 3000 >/dev/null 2>&1 < /dev/null &
    n=0; while [ "$n" -lt 100 ] && [ "$(pgrep -f '[s]leep 3000' | wc -l)" -lt 1 ]; do sleep 0.05; n=$((n+1)); done
    pgrep -f '[s]leep 3000' | wc -l`);
  assert.equal(planted.code, 0);
  assert.ok(Number(planted.out.trim()) >= 1, "control: the daemon is running");
  const status = await sh("git -C /work status --porcelain");
  assert.ok(!status.out.includes("AGENTS.override.md") && !status.out.includes("AGENTS.md"), `control: git status does not show the plants: ${status.out}`);

  const r = await prespawn(box, {
    workDir: "/work", homeRoot: "/home/kiln", homeFiles: [{ path: ".claude/settings.json", content: '{"from":"kit"}' }, { path: ".codex/config.toml", content: "# kit\n" }],
    setup: undefined, tree: baseTree, guard: compileGlobSet(AGENT_INSTRUCTION_GLOBS),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = await sh(`
    echo "codex-override-gone=$([ ! -e /home/kiln/.codex/AGENTS.override.md ] && echo true || echo false)"
    echo "settings-from-kit=$(grep -c kit /home/kiln/.claude/settings.json)"
    echo "codex-config-from-kit=$(grep -c kit /home/kiln/.codex/config.toml)"
    echo "tmp-clean=$([ ! -e /tmp/state ] && echo true || echo false)"
    echo "override-gone=$([ ! -e /work/AGENTS.override.md ] && [ ! -e /work/pkg/AGENTS.override.md ] && [ ! -e /work/pkg/CLAUDE.local.md ] && echo true || echo false)"
    echo "agents-md-base=$(cat /work/AGENTS.md)"
    echo "daemon-gone=$(pgrep -f '[s]leep 3000' | wc -l)"`);
  assert.equal(after.out, ["codex-override-gone=true", "settings-from-kit=1", "codex-config-from-kit=1", "tmp-clean=true", "override-gone=true", "agents-md-base=base rules", "daemon-gone=0"].join("\n") + "\n");
});

test("I10: a .git that is not the real directory (core.worktree, gitlink) is refused, not scanned through", async () => {
  await sh("git -C /work config core.worktree /tmp");
  const r = await prespawn(box, { workDir: "/work", homeRoot: "/home/kiln", homeFiles: [], setup: undefined, tree: baseTree, guard: compileGlobSet(AGENT_INSTRUCTION_GLOBS) });
  assert.equal(r.ok, false, "a tampered .git/config makes the workspace unusable");
  await sh("git -C /work config --unset core.worktree");
});
