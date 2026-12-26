import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createProjectRepos, runGit, publish } from "../git/index.ts";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { markRunning } from "../store/fixtures/busy-task.ts";
import { sweepStaleGraderRefs } from "./grader-sweep.ts";
import { openRuntime } from "./runtime.ts";

const TEMPLATE = readFileSync(new URL("../../../kit/templates/.kiln/project.yaml", import.meta.url), "utf8").replace("id: replace-me", "id: demo").replace("REPLACE-WITH-CODEX-MODEL-ID", "gpt-5.1-codex").replace("REPLACE-WITH-CLAUDE-MODEL-ID", "claude-sonnet-4-5").replace(/^repo:.*$/m, "repo: { path: /x, base_branch: main }");
const TASK = `task_id: "demo#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`;
const dirs: string[] = [];
after(() => cleanup(...dirs));

const refs = async (gitDir: string): Promise<string[]> => (await runGit(["for-each-ref", "--format=%(refname)", "refs/heads/kiln-grade/"], { gitDir })).stdout.toString().split("\n").filter(Boolean).map((r) => r.split("/")[3]!);
const sha = "5".repeat(40);

test("engine start removes the grader refs that a killed run left, and keeps the ref of another task that is running (openRuntime startup)", async () => {
  const root = await tmp();
  dirs.push(root);
  const source = await initBare(join(root, "source.git"));
  await commitFiles(source, { "package.json": "{}\n", ".kiln": { "project.yaml": TEMPLATE } }, { branch: "main" });
  writeFileSync(join(root, "task.yaml"), TASK);
  const rt = await openRuntime({
    taskFile: join(root, "task.yaml"), repo: source, baseBranch: "main", home: join(root, "home"), env: { OPENAI_API_KEY: "k-0123456789", ANTHROPIC_API_KEY: "k-9876543210" },
    codexPricing: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 }, notify: () => undefined, recoverSlots: { list: async () => [], destroy: async () => undefined },
  });
  try {
    const { git, store, cfg } = rt.deps;
    store.createTask({ id: "demo#2", project: "demo", maxRuns: 5 });
    markRunning(join(root, "home", "kiln.sqlite"), "demo#2");
    for (const slug of ["demo-1", "demo-2", "demo-3"]) await runGit(["update-ref", `refs/heads/kiln-grade/${slug}/${sha}`, cfg.baseSha], { gitDir: git.engineGit });
    await publish(git, { base: "main" });
    assert.deepEqual(await refs(git.mirrorGit), ["demo-1", "demo-2", "demo-3"], "control: the mirror holds all three");
    await rt.deps.startup();
    assert.deepEqual(await refs(git.engineGit), ["demo-2"], "the leftovers of this task and of an idle one are gone; the running task's ref stays");
    assert.deepEqual(await refs(git.mirrorGit), ["demo-2"]);
  } finally {
    rt.close();
  }
});

test("a sweep that fails is told to a person, and so is a failure to read which tasks are running", async () => {
  const told: string[] = [];
  const broken = { engineGit: "/nonexistent/engine.git", mirrorGit: "/nonexistent/mirror.git", lockPath: "/nonexistent/lock" } as never;
  await sweepStaleGraderRefs({ store: { listBusyTaskIds: () => [] }, git: broken, projectId: "p", ownTask: "p#1", baseBranch: "main", notify: (l) => void told.push(l) });
  assert.match(told.join(""), /sweep of stale grader refs/);
  const root = await tmp();
  dirs.push(root);
  const real = await createProjectRepos(root);
  const told2: string[] = [];
  await sweepStaleGraderRefs({ store: { listBusyTaskIds: () => { throw new Error("db gone"); } }, git: real, projectId: "p", ownTask: "p#1", baseBranch: "main", notify: (l) => void told2.push(l) });
  assert.match(told2.join(""), /were not swept: db gone/);
});
