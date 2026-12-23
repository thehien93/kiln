import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { NOT_SEEN, scanCds } from "./shell-cd.ts";

// L140, L147: a failed `cd` stops the script. The check is a line rule: two exact shapes pass, everything else is flagged.
const ROOT = new URL("../../../", import.meta.url).pathname;

/** Lines that only mention the word (an echo, a message): path -> exact trimmed line. An entry that matches no line fails. */
const EXCEPTIONS: Readonly<Record<string, readonly string[]>> = {};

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
  "cd x || true", "cd x || echo hi", "if cd x || true; then run; fi", "cd x && run\nnext", "cd x &&\n  run", "cd", "pushd x", "popd",
  "cat <<EOF\nset -e\nEOF\ncd x", "set -e\nrun\nset +e\ncd x", "set -e\nset +o errexit\ncd x", "cd x\nset -e", "( set -e; run )\ncd x", "(run; set -e)\ncd x",
  "echo set -e\ncd x", "run && set -e\ncd x", "set -e\ncd x || true", "set -e\nif cd x; then run; fi", "set -e\ncd x && run", "set -e\ncd x | cat",
  "set -e\ncd x", "set -o errexit\ncd x", "set -euo pipefail\ncd x", "(cd x; a)", "(cd x && a; b)", "(cd x && a || b)", "(cd x && a)", "( cd x && a && b | c )",
  "x=`cd d && pwd`", "x=$(cd d && pwd)", 'D="$(cd "$(dirname "$0")" && pwd)"', "cd x || { echo no; }",
  "cd x || { exit 1; echo no; }", "case $w in a) cd x ;; esac", "case $w in a) cd x || exit 1 ;; esac", 'sh -c "cd /tmp; run"', 'sh -c "cd /tmp || exit 1; run"',
  "bash -lc 'cd /tmp && run'", "builtin cd x", "builtin cd x || exit 1", "cd x |\n  exit 1", "cd x \\\n  || exit 1", 'cat <<EOF\ncd x\nEOF',
  // Second review: these passed the parser.
  "cd x || exit 1 | cat", "cd x || exit 1 &", "set -- -e\ncd x", "FOO=1 cd x", "command -p cd x", "command cd x || exit 1", "cd x || exit 1; run",
  "cd x || exit 1 && run", "cd x || exit", "cd x || exit 1 # note", 'cd $dir || exit 1', 'cd "$(dirname "$0")" || exit 1', 'cd "`pwd`" || exit 1',
  "cd x y || exit 1", "cd -P x || exit 1", "cd x || return 1", "cd x || exit 1 ||", "cd 'x' || exit 1", 'cd "a\\"b" || exit 1', "z=$(cd x && pwd)", "z=$(cd x && ls) || exit 1",
  "z=$(cd x && pwd) || exit", "echo cd", "x=cd", "popd || exit 1", "pushd x || exit 1", "cd x||exit 1", "cd  x || exit 1", "cd x || exit  1",
];
const GOOD: readonly string[] = [
  "cd /work || exit 1", 'cd "$repo" || exit 1', "  cd x || exit 2  ", 'cd "a;b" || exit 1', 'cd "$SCRIPT_DIR" || exit 1', 'cd "${HERE}/sub dir" || exit 12',
  "cd ../x-y_z.1 || exit 1", "SCRIPT_DIR=$(cd \"$HERE\" && pwd) || exit 1", "d=$(cd x && pwd) || exit 3", "#!/bin/sh\n# cd into the dir\nrun",
  'echo "no change dir"', "run\n  cd x || exit 1\nrun", "# cd x\nrun", "cd_it=1", "abcd x",
];

test("the cd scan flags everything but the two exact shapes (L140, L147)", () => {
  assert.deepEqual(BAD.filter((src) => scanCds(src).hits.length === 0), []);
  assert.deepEqual(GOOD.filter((src) => scanCds(src).hits.length !== 0), []);
});

test("a line that only mentions the word passes as an exact exception, and a stale exception fails (L140)", () => {
  const mention = 'echo "cd into x"';
  assert.deepEqual(scanCds(mention).hits, [1]);
  assert.deepEqual(scanCds(`run\n  ${mention}`, [mention]), { hits: [], unusedExceptions: [] });
  assert.deepEqual(scanCds("run", [mention]).unusedExceptions, [mention]);
  assert.deepEqual(scanCds(`${mention} # more`, [mention]).hits, [1], "an exception is the whole line, not a part of it");
});

test("what the cd scan does not see is stated, and a change of the statement is a change of the check (L113)", () => {
  assert.equal(createHash("sha256").update(NOT_SEEN).digest("hex"), "b45588004d7bf30cb628a459225774d4f186ead3a38b704bc9baf4cc3a391b73");
});

test("every shell script under kit/, docs/spikes/ and scripts/ stops when a cd fails (L140)", () => {
  const files = ["kit", "docs/spikes", "scripts"].flatMap((d) => {
    try { return shellFiles(join(ROOT, d)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  });
  assert.ok(files.length >= 10, "the scan found the spike scripts");
  const found = files.map((f) => ({ path: relative(ROOT, f), ...scanCds(readFileSync(f, "utf8"), EXCEPTIONS[relative(ROOT, f)] ?? []) }));
  assert.deepEqual(found.flatMap((r) => r.hits.map((n) => `${r.path}:${n}`)), []);
  assert.deepEqual(found.flatMap((r) => r.unusedExceptions.map((e) => `${r.path}: ${e}`)), []);
  assert.deepEqual(Object.keys(EXCEPTIONS).filter((p) => !found.some((r) => r.path === p)), [], "an exception names a file that is scanned");
});
