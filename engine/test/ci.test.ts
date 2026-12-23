import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

const read = (p: string) => readFile(new URL(`../../${p}`, import.meta.url), "utf8");

type Workflow = {
  on: { pull_request: unknown; push: { branches: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, { steps: { uses?: string; run?: string }[] }>;
};

test("workflow runs on every PR and on main, without path filters", async () => {
  const text = await read(".github/workflows/ci.yml");
  const wf = parse(text) as Workflow;
  assert.deepEqual(wf.on.push.branches, ["main"]);
  assert.ok("pull_request" in wf.on);
  assert.doesNotMatch(text, /paths(-ignore)?:/);
  assert.doesNotMatch(text, /secrets\./);
});

test("workflow has read-only contents permission and jobs test, docker-shard and docker", async () => {
  const wf = parse(await read(".github/workflows/ci.yml")) as Workflow;
  assert.deepEqual(wf.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(wf.jobs).sort(), ["docker", "docker-shard", "test"]);
  const runs = (job: string) => wf.jobs[job]!.steps.map((s) => s.run).filter(Boolean);
  assert.deepEqual(runs("test"), [
    "pnpm install --frozen-lockfile",
    "pnpm typecheck",
    "pnpm test",
    "node --test engine/test/test-split.test.ts",
  ]);
  assert.ok(runs("docker-shard").some((r) => r?.startsWith("node --test --test-shard=")));
});

test("third-party actions are pinned by full commit SHA; node and pnpm are pinned", async () => {
  const text = await read(".github/workflows/ci.yml");
  const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
  assert.ok(uses.length > 0);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u);
  assert.match(text, /NODE_VERSION: "\d+\.\d+\.\d+"/);
  assert.match(text, /PNPM_VERSION: "\d+\.\d+\.\d+"/);
});

