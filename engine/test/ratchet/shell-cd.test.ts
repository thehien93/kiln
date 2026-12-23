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
  // L140 review: the forms the first scan accepted.
  "cd x || true", "cd x || echo hi", "if cd x || true; then run; fi", "cd x && run\nnext", "cd x &&\n  run", "cd", "pushd x", "popd",
  "cat <<EOF\nset -e\nEOF\ncd x", "set -e\nrun\nset +e\ncd x", "set -e\nset +o errexit\ncd x", "cd x\nset -e", "( set -e; run )\ncd x", "(run; set -e)\ncd x",
  "echo set -e\ncd x", "run && set -e\ncd x", "set -e\ncd x || true", "set -e\nif cd x; then run; fi", "set -e\ncd x && run", "set -e\ncd x | cat",
  "(cd x; a)", "(cd x && a; b)", "(cd x && a || b)", "(cd x && a\nb)", "x=`cd d && pwd`", 'echo "unterminated\ncd x || exit 1', "cd x || { echo no; }",
  "cd x || { exit 1; echo no; }", "case $w in a) cd x ;; esac", 'sh -c "cd /tmp; run"', "bash -lc 'cd /tmp && run'", "cat <<EOF\nunterminated", "builtin cd x",
  "case $w in a) cd x || exit 1 ;; b) cd y ;; esac", "cd x |\n  exit 1",
];
const GOOD: readonly string[] = [
  "cd /work || exit 1", 'cd "$(dirname "$0")" || exit 1', "(cd x && find .)", 'D="$(cd "$(dirname "$0")" && pwd)"', "( cd x && a && b | c )",
  "set -eu\ncd /work", "set -e\ncd x", "set -o errexit\ncd x", "set -euo pipefail\nrun; cd x", "#!/bin/sh\n# cd into the dir\nrun", "cd x \\\n  || exit 1",
  'echo "no change dir"', 'cd "a;b" || exit 1', "cd x || return 1", "cd x || exit", "cd x || { echo no; exit 1; }", "cd x || {\n echo no\n exit 2\n}",
  "cat <<EOF\ncd x\nEOF\nrun", "cat <<'EOF'\nset +e\ncd x\nEOF\nset -e\ncd y", 'sh -c "cd /tmp || exit 1; run"', "case $w in a) cd x || exit 1 ;; esac",
  "cd x 2>&1 || exit 1", "builtin cd x || exit 1", "run && cd x || exit 1", "if cd x || exit 1; then run; fi", "set -e\nrun && cd x", "echo 'cd x'", 'echo "cd x"',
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
