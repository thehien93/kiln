import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { glob, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const SHARD_ID = "docker-shard";
const SHARDS = 4;

interface Step {
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  name?: string;
  needs?: string[] | string;
  if?: string;
  "timeout-minutes"?: number;
  strategy?: { "fail-fast"?: boolean; matrix?: { shard?: number[] } };
  steps: Step[];
}

async function loadJobs(): Promise<Record<string, Job>> {
  const doc = parse(await readFile(join(root, ".github/workflows/ci.yml"), "utf8"));
  return doc.jobs;
}

async function dockerGlob(): Promise<string> {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const m = /^node --test "([^"]+)"$/.exec(pkg.scripts["test:docker"]);
  assert.ok(m, 'test:docker must be exactly: node --test "<glob>"');
  return m[1]!;
}

function shardCommand(jobs: Record<string, Job>): { step: string; total: number } {
  const steps = jobs[SHARD_ID]!.steps.filter((s) => s.run?.includes("--test-shard"));
  assert.equal(steps.length, 1, "exactly one step runs the sharded docker tests");
  const step = steps[0]!.run!.trim();
  const m = /^node --test --test-concurrency=2 --test-shard=\$\{\{ matrix\.shard \}\}\/(\d+) "(.+)"$/.exec(step);
  assert.ok(m, `shard step has an unexpected shape: ${step}`);
  assert.equal(Number(m[1]), SHARDS, "four shards: no shard near its limit of 15 minutes");
  return { step, total: Number(m[1]) };
}

/** Runs every shard against a tree of fake test files and returns the files each one ran. */
async function runShards(files: string[], total: number, flagsFor: (i: number) => string[], pattern: string) {
  if (files.length === 0) throw new Error("the docker file list is empty");
  const dir = await mkdtemp(join(tmpdir(), "kiln-shards-"));
  try {
    for (const f of files) {
      await mkdir(join(dir, f, ".."), { recursive: true });
      await writeFile(join(dir, f), `import { test } from "node:test";\ntest(${JSON.stringify(f)}, () => {});\n`);
    }
    const out: string[][] = [];
    for (let i = 1; i <= total; i++) {
      const args = ["--test", "--test-reporter=tap", "--test-concurrency=2", ...flagsFor(i), pattern];
      const { stdout } = await run(process.execPath, args, { cwd: dir, env: { PATH: process.env.PATH ?? "" } });
      out.push([...stdout.matchAll(/^ok \d+ - (.+)$/gm)].map((m) => m[1]!).sort());
    }
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const FAKE = [
  "engine/a.docker.test.ts",
  "engine/nested/b.docker.test.ts",
  "engine/nested/deep/c.docker.test.ts",
  "engine/with space/d.docker.test.ts",
  "engine/e.docker.test.ts",
  "engine/nested/f.docker.test.ts",
  "engine/g.docker.test.ts",
];

test("the shard job is a 15 minute matrix whose command is the test:docker glob, flag first", async () => {
  const jobs = await loadJobs();
  const job = jobs[SHARD_ID]!;
  assert.ok(job, `job ${SHARD_ID} missing`);
  const { total, step } = shardCommand(jobs);
  assert.equal(job["timeout-minutes"], 15);
  assert.equal(job.name, `docker shard ${"${{ matrix.shard }}"}/${total}`);
  assert.equal(job.strategy?.["fail-fast"], false);
  assert.deepEqual(job.strategy?.matrix?.shard, Array.from({ length: total }, (_, i) => i + 1));
  assert.ok(step.endsWith(`"${await dockerGlob()}"`), "shard glob differs from package.json test:docker");
});

test("the shards of a real node run cover a tree of docker files exactly once", async () => {
  const jobs = await loadJobs();
  const { total } = shardCommand(jobs);
  const pattern = await dockerGlob();
  const shards = await runShards(FAKE, total, (i) => [`--test-shard=${i}/${total}`], pattern);
  assert.deepEqual(shards.flat().sort(), [...FAKE].sort());
  assert.ok(shards.every((s) => s.length > 0), "a shard ran no file");
});

test("an empty docker file list fails", async () => {
  await assert.rejects(runShards([], 4, (i) => [`--test-shard=${i}/4`], await dockerGlob()), /empty/);
});

test("the real repo has at least one docker file per shard", async () => {
  const { total } = shardCommand(await loadJobs());
  const files: string[] = [];
  for await (const f of glob(await dockerGlob(), { cwd: root })) files.push(f);
  assert.ok(files.length >= total, `${files.length} docker files cannot fill ${total} shards`);
});

test("docker is the aggregate: needs every shard, runs always, fails unless all succeeded", async () => {
  const job = (await loadJobs()).docker!;
  assert.equal(job.name, "docker");
  assert.deepEqual([job.needs].flat(), [SHARD_ID]);
  assert.match(String(job.if), /^\$\{\{\s*always\(\)\s*\}\}$|^always\(\)$/);
  assert.equal(job.steps.length, 1);
  const step = job.steps[0]!;
  assert.equal(step.env?.SHARDS_RESULT, `\${{ needs.${SHARD_ID}.result }}`);
  for (const [result, code] of [["success", 0], ["failure", 1], ["cancelled", 1], ["skipped", 1], ["", 1]] as const) {
    const r = await run("sh", ["-c", step.run!], { env: { PATH: process.env.PATH ?? "", SHARDS_RESULT: result } }).then(
      () => 0,
      (e: { code: number }) => e.code,
    );
    assert.equal(r, code, `aggregate with shard result "${result}"`);
  }
});

test("action pins are commit SHAs and credentials are not persisted", async () => {
  const text = await readFile(join(root, ".github/workflows/ci.yml"), "utf8");
  const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
  assert.ok(uses.length > 0);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, `unpinned action ${u}`);
  const doc = parse(text);
  assert.deepEqual(doc.permissions, { contents: "read" });
  const checkouts = Object.values(doc.jobs as Record<string, Job>).flatMap((j) =>
    j.steps.filter((s) => (s as { uses?: string }).uses?.startsWith("actions/checkout")),
  );
  assert.equal(checkouts.length, 2, "test and docker-shard each check out");
  for (const c of checkouts) assert.equal((c as { with?: Record<string, unknown> }).with?.["persist-credentials"], false);
});
