import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { glob } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

async function scriptGlob(name: string): Promise<string> {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const script: unknown = pkg.scripts?.[name];
  assert.equal(typeof script, "string", `script ${name} missing`);
  const m = /^node --test "([^"]+)"$/.exec(script as string);
  assert.ok(m, `script ${name} must be exactly: node --test "<glob>"`);
  return m[1]!;
}

async function expand(pattern: string, cwd: string): Promise<string[]> {
  const out: string[] = [];
  for await (const f of glob(pattern, { cwd })) out.push(f);
  return out.sort();
}

const FAST = [
  "engine/a.test.ts",
  "engine/nested/b.test.ts",
  "engine/nested/deep/c.test.ts",
  "engine/with space/d.test.ts",
];
const DOCKER = [
  "engine/e.docker.test.ts",
  "engine/nested/f.docker.test.ts",
  "engine/nested/deep/g.docker.test.ts",
  "engine/with space/h.docker.test.ts",
];
const OTHER = ["engine/helper.ts", "engine/nested/notatest.ts", "engine/docker.ts"];

test("fast and docker globs split a nested tree, including a path with a space", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-split-"));
  try {
    for (const f of [...FAST, ...DOCKER, ...OTHER]) {
      await mkdir(join(dir, f, ".."), { recursive: true });
      await writeFile(join(dir, f), "");
    }
    const fast = await expand(await scriptGlob("test"), dir);
    const docker = await expand(await scriptGlob("test:docker"), dir);
    assert.deepEqual(fast, [...FAST].sort());
    assert.deepEqual(docker, [...DOCKER].sort());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("on the real repo both sets are non-empty and disjoint", async () => {
  const fast = await expand(await scriptGlob("test"), root);
  const docker = await expand(await scriptGlob("test:docker"), root);
  assert.ok(fast.length > 0, "fast set is empty");
  assert.ok(docker.length > 0, "docker set is empty");
  assert.ok(fast.every((f) => f.endsWith(".test.ts") && !f.endsWith(".docker.test.ts")));
  assert.ok(docker.every((f) => f.endsWith(".docker.test.ts")));
  assert.ok(fast.includes("engine/test/test-split.test.ts"), "guard itself must be in the fast set");
});

// #205: the docker shards. Every docker test file runs in exactly one shard when the matrix lists 1..N, the command says `/N` with the
// same N, the flag order is the one node reads (shard before the glob), at most two files run at a time, and the gate job fails for
// any shard that did not succeed (a skipped or cancelled shard is not "success").
test("the CI docker shards: 1..N each once, the same N in the command, two files at a time, the gate needs every shard to succeed", async () => {
  const ci = await readFile(join(root, ".github/workflows/ci.yml"), "utf8");
  const matrix = /matrix:\s*\n\s*shard:\s*\[([0-9, ]+)\]/.exec(ci);
  assert.ok(matrix, "the shard matrix is not found");
  const shards = matrix[1]!.split(",").map((s) => Number(s.trim()));
  const n = shards.length;
  assert.deepEqual(shards, Array.from({ length: n }, (_, i) => i + 1), "the matrix must be 1..N without a gap or a repeat");
  assert.ok(n >= 4, "four shards or more: no shard near its limit of 15 minutes");
  assert.ok(ci.includes(`name: docker shard \${{ matrix.shard }}/${n}`), "the job name carries N");
  const cmd = /- run: (node --test [^\n]*"engine\/\*\*\/\*\.docker\.test\.ts")/.exec(ci);
  assert.ok(cmd, "the docker command is not found");
  assert.equal(cmd[1], `node --test --test-concurrency=2 --test-shard=\${{ matrix.shard }}/${n} "engine/**/*.docker.test.ts"`, "flags before the glob, N the same as the matrix, two files at a time");
  assert.match(ci, /needs: \[docker-shard\][\s\S]*if: \$\{\{ always\(\) \}\}[\s\S]*test "\$SHARDS_RESULT" = success/, "the gate fails for a failed, skipped or cancelled shard");
  // Node numbers the files of the glob and gives file i to shard (i mod N): so every file is in exactly one shard when 1..N all run.
  const files = await expand("engine/**/*.docker.test.ts", root);
  const per = Array.from({ length: n }, (_, s) => files.filter((_, i) => i % n === s));
  assert.equal(per.flat().length, files.length);
  assert.ok(per.every((p) => p.length > 0), "no shard is empty");
});
