import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

const read = (p: string) => readFile(new URL(`../../${p}`, import.meta.url), "utf8");

type Workflow = {
  on: { pull_request: unknown; push: { branches: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, { steps: { uses?: string; run?: string; with?: Record<string, unknown> }[] }>;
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
  assert.ok(runs("docker-shard").some((r) => r?.startsWith("node --test --test-concurrency=2 --test-shard=")));
});

test("third-party actions are pinned by full commit SHA; node and pnpm are pinned", async () => {
  const text = await read(".github/workflows/ci.yml");
  const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
  assert.ok(uses.length > 0);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u);
  assert.match(text, /NODE_VERSION: "\d+\.\d+\.\d+"/);
  assert.match(text, /PNPM_VERSION: "\d+\.\d+\.\d+"/);
});


test("only the job test fetches the whole history, so that origin/main exists there", async () => {
  const wf = parse(await read(".github/workflows/ci.yml")) as Workflow;
  const checkout = (job: string) => wf.jobs[job]!.steps.find((s) => s.uses?.startsWith("actions/checkout@"))?.with;
  assert.equal(checkout("test")?.["fetch-depth"], 0);
  assert.equal(checkout("test")?.["persist-credentials"], false);
  assert.equal(checkout("docker-shard")?.["fetch-depth"], undefined);
});

// A ratchet that compares its list with the one on main needs the ref. In CI a missing ref is a failure, never a skip.
const ref = (): { ok: boolean; why: string } => {
  try {
    const sha = execFileSync("git", ["-C", new URL("../../", import.meta.url).pathname, "rev-parse", "--verify", "origin/main"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { ok: true, why: sha };
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
};

test("in CI the ref origin/main can be read (a ratchet compares with main there)", (t) => {
  const r = ref();
  if (r.ok) t.diagnostic(`origin/main is ${r.why}`);
  if (process.env["CI"] !== undefined) assert.ok(r.ok, `CI is set and origin/main cannot be read (${r.why}): the checkout of the job test needs fetch-depth: 0`);
  else if (!r.ok) t.skip("origin/main is not in this checkout and CI is not set; CI checks it");
});
