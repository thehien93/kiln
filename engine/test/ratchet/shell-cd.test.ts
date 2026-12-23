import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { unguardedCds } from "./shell-cd.ts";

// L140: a failed `cd` stops the script.
const ROOT = new URL("../../../", import.meta.url).pathname;

function shellFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : shellFiles(p);
    return e.isFile() && e.name.endsWith(".sh") ? [p] : [];
  });
}

const BAD: readonly string[] = [
  "cd /work", 'cd "$repo"', "mkdir -p x; cd x", "set -u\ncd /work", "if true; then cd x; fi", 'sh -c "mkdir a; cd /tmp; run"',
  "( cd x; run )", "echo hi\n  cd x\nrun", "# set -e\ncd x", "cd x # || exit 1\nrun",
];
const GOOD: readonly string[] = [
  "cd /work || exit 1", 'cd "$(dirname "$0")" || exit 1', "cd x && run", "(cd x && find .)", 'D="$(cd "$(dirname "$0")" && pwd)"',
  "set -eu\ncd /work", "set -e\ncd x", "#!/bin/sh\n# cd into the dir\nrun", "cd x \\\n  || exit 1", 'echo "no change dir"',
];

test("the cd scan flags a cd with no stop on failure and leaves guarded ones alone (L140)", () => {
  assert.deepEqual(BAD.filter((src) => unguardedCds(src).length === 0), []);
  assert.deepEqual(GOOD.filter((src) => unguardedCds(src).length !== 0), []);
});

test("every shell script under kit/, docs/spikes/ and scripts/ stops when a cd fails (L140)", () => {
  const files = ["kit", "docs/spikes", "scripts"].flatMap((d) => {
    try { return shellFiles(join(ROOT, d)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  });
  assert.ok(files.length >= 10, "the scan found the spike scripts");
  const hits = files.flatMap((f) => unguardedCds(readFileSync(f, "utf8")).map((n) => `${relative(ROOT, f)}:${n}`));
  assert.deepEqual(hits, []);
});
