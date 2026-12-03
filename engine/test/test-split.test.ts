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
