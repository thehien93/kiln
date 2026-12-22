import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_DIFF_BYTES, parseDiff } from "./diff-lines.ts";
import { MAX_NAMES_LINE, MAX_SPLITS, binarySides, keyOf, labelOf, pathToken, prefixed, splitPair } from "./diff-paths.ts";
import type { Pair } from "./diff-paths.ts";
import { MAX_SUMMARY_BYTES, wholeDiffProblems } from "./diff-whole.ts";
import { ContextError, buildEvalBrief } from "./index.ts";
import type { EvalBriefInput } from "./index.ts";
import { TASK } from "./test-fixtures.ts";

// Finding 1 of #117: one long header line took quadratic time, and the size limit sat after parsing. Growth is measured as the
// ratio of CPU time for the same number of characters in short and in long lines, never as wall time (the machine is shared).
const cpuMs = (f: () => void): number => { const t = process.cpuUsage(); f(); const u = process.cpuUsage(t); return (u.user + u.system) / 1000; };
function perChar(f: () => void, chars: number): number {
  let k = 1;
  let ms = cpuMs(() => { for (let i = 0; i < k; i++) f(); });
  while (ms < 30) { k *= 2; ms = cpuMs(() => { for (let i = 0; i < k; i++) f(); }); } // at least 30 ms of work per sample, so that timer noise does not decide
  return Math.min(...[0, 1, 2].map(() => cpuMs(() => { for (let i = 0; i < k; i++) f(); }))) / (k * chars);
}
/** CPU time per character in a long line divided by the same in a short line: about 1 when linear, long / short when quadratic. */
function growth(make: (n: number) => () => void, short = 2500, long = 15000): number {
  return perChar(make(long), long) / perChar(make(short), short);
}
const RATIO = 3; // linear is about 1; quadratic is long / short = 6
const spaced = (n: number): string => "x ".repeat(n / 2);
const section = (name: string): string => `diff --git a/${name} b/${name}\nindex 1111111..2222222 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-a\n+b\n`;

test("growth: one long `diff --git` line (plain names with spaces) takes linear time", () => {
  const r = growth((n) => { const d = section(spaced(n)); return () => assert.equal(parseDiff(d).problem, undefined); });
  assert.ok(r < RATIO, `ratio ${r.toFixed(2)}`);
});

test("growth: a long line of quoted names, of ` b/` names and of a Binary files line takes linear time", () => {
  const quoted = (n: number): string => `"${"\\303\\251 ".repeat(n / 8)}"`;
  const cases: [string, (n: number) => string][] = [
    ["quoted", (n) => `diff --git "a/${quoted(n).slice(1)} "b/${quoted(n).slice(1)}\n`],
    ["many b/", (n) => `diff --git a/${"b/ ".repeat(n / 3)} b/${"b/ ".repeat(n / 3)}\n`],
    ["binary", (n) => `diff --git a/${spaced(n)} b/${spaced(n)}\nindex 1111111..2222222 100644\nBinary files a/${spaced(n)} and b/${spaced(n)} differ\n`],
  ];
  for (const [what, line] of cases) {
    const r = growth((n) => { const d = line(n); return () => void parseDiff(d); });
    assert.ok(r < RATIO, `${what}: ratio ${r.toFixed(2)}`);
  }
});

test("growth: splitPair and binarySides on one long line, and every other long line of a diff", () => {
  const sp = growth((n) => { const s = `a/${spaced(n)} b/${spaced(n)}`; return () => void splitPair(s); });
  const bs = growth((n) => { const s = `a/${spaced(n)} and b/${spaced(n)}`; return () => void binarySides(s); });
  assert.ok(sp < RATIO && bs < RATIO, `${sp.toFixed(2)} ${bs.toFixed(2)}`);
  // a long line anywhere else: a hunk line, the heading after @@, ---/+++ and rename lines of one long name
  const rest = growth((n) => {
    const name = "y".repeat(n);
    const d = `diff --git a/${name} b/${name}\nindex 1111111..2222222 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@ ${"h".repeat(n)}\n-${"a".repeat(n)}\n+${"b".repeat(n)}\n`;
    return () => assert.equal(parseDiff(d).problem, undefined);
  }, 2500, 15000);
  assert.ok(rest < RATIO, `ratio ${rest.toFixed(2)}`);
});

const raw = (name: string): Buffer => Buffer.from(`:100644 100644 ${"1".repeat(40)} ${"2".repeat(40)} M\0${name}\0`, "latin1");
const numstat = (name: string): Buffer => Buffer.from(`1\t1\t${name}\0`, "latin1");

test("growth: wholeDiffProblems and buildEvalBrief on one long header line", () => {
  const whole = growth((n) => {
    const name = spaced(n);
    const d = section(name).replaceAll("1111111", "1".repeat(40)).replaceAll("2222222", "2".repeat(40));
    return () => assert.deepEqual(wholeDiffProblems(d, { raw: raw(name), numstat: numstat(name) }), []);
  });
  const brief = growth((n) => {
    const d = section(spaced(n));
    return () => assert.ok(buildEvalBrief(base(d)).ok);
  });
  assert.ok(whole < RATIO && brief < RATIO, `${whole.toFixed(2)} ${brief.toFixed(2)}`);
});

const base = (diff: string): EvalBriefInput => ({
  runId: "r-0009", attempt: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), task: TASK, contractMd: "# Contract\n### AC 1\nEmoji", diff,
  verify: { passed: true, tiers: [{ tier: "V1", status: "pass" }] }, skill: { path: "kit/skills/evaluate/SKILL.md", text: "You are the evaluator." },
});

// The same answers as the quadratic reference, which is the code before the fix.
function reference(rest: string): Pair[] {
  const out: Pair[] = [];
  for (let i = rest.indexOf(" "); i >= 0; i = rest.indexOf(" ", i + 1)) {
    const a = prefixed(rest.slice(0, i), "a/");
    const b = prefixed(rest.slice(i + 1), "b/");
    if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) out.push({ a: keyOf(a), b: keyOf(b), label: labelOf(b) });
  }
  return out;
}
function referenceBinary(rest: string): { a: unknown; b: unknown }[] {
  const key = (x: Buffer | null | undefined): string | null | undefined => (x === null || x === undefined ? x : keyOf(x));
  const out: { a: unknown; b: unknown }[] = [];
  for (let i = rest.indexOf(" and "); i >= 0; i = rest.indexOf(" and ", i + 1)) out.push({ a: key(prefixed(rest.slice(0, i), "a/")), b: key(prefixed(rest.slice(i + 5), "b/")) });
  return out;
}
const matches = (e: { a: unknown; b: unknown }): boolean => e.a !== undefined && e.b !== undefined;

test("the linear split returns the same pairs as the quadratic one on 100 000 random lines, valid and invalid", () => {
  let seed = 20260101;
  const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const ATOMS = ["a", "b", "/", " ", '"', "\\", "x", "0", "1", "7", "\n", "\t", "\u00e9", "\\n", '\\"', "\\303", "\\141", " b/", " a/", "a/", "b/", " and ", "/dev/null", "\x7f", "\u0001", "\\\\", "and"];
  const make = (): string => Array.from({ length: rnd(14) }, () => ATOMS[rnd(ATOMS.length)]!).join("");
  const CH = ["a", "b", "x", " ", "/", " b/", " a/", "\u00e9", "\n", "\t", '"', "\\", "\u00ff", "\u0001", "and", " and ", "."];
  const quote = (s: string): string => `"${[...Buffer.from(s, "utf8")].map((b) => (b === 34 ? '\\"' : b === 92 ? "\\\\" : b === 10 ? "\\n" : b === 9 ? "\\t" : b < 32 || b > 126 ? `\\${b.toString(8).padStart(3, "0")}` : String.fromCharCode(b))).join("")}"`;
  const tok = (p: string, s: string): string => (/[\u0000-\u001f\u007f"\\\u0080-\uffff]/.test(s) || rnd(6) === 0 ? quote(p + s) : p + s);
  const nm = (): string => Array.from({ length: 1 + rnd(8) }, () => CH[rnd(CH.length)]!).join("");
  let withPairs = 0;
  let refused = 0;
  for (let i = 0; i < 100_000; i++) {
    const x = nm();
    const y = rnd(3) === 0 ? x : nm();
    const rest = i % 2 === 0 ? `${tok("a/", x)} ${tok("b/", y)}` : i % 4 === 1 ? `${tok("a/", x)} and ${tok("b/", y)}` : `a/${make()} b/${make()}`;
    const want = reference(rest);
    const got = splitPair(rest);
    if (got.problem !== undefined) { refused++; assert.ok(want.length > MAX_SPLITS, `refused ${JSON.stringify(rest)}`); continue; }
    assert.deepEqual(got.pairs, want, JSON.stringify(rest));
    if (want.length > 0) withPairs++;
    const bin = binarySides(rest);
    assert.equal(bin.problem, undefined);
    assert.deepEqual(bin.sides!.filter(matches), referenceBinary(rest).filter(matches), JSON.stringify(rest));
  }
  assert.ok(withPairs > 40_000, `${withPairs} lines with a pair: the generator reaches valid names`);
  assert.equal(refused, 0);
});

test("pathToken is unchanged: the reference above depends on it", () => {
  assert.equal(pathToken('"\\303\\251"')?.toString("latin1"), "\u00c3\u00a9");
});

// L111: each bound moved by one in both directions.
test("the limit of one names line: an honest name passes, one more character is refused with the reason", () => {
  const name = (n: number): string => "n".repeat(n);
  // the longest honest line: two quoted 4096-byte names, each byte as \ooo
  const quoted = `"${"\\303".repeat(4096)}"`;
  const honest = `diff --git "a/${quoted.slice(1, -1)}" "b/${quoted.slice(1, -1)}"\nindex 1111111..2222222 100644\n--- "a/${quoted.slice(1, -1)}"\n+++ "b/${quoted.slice(1, -1)}"\n@@ -1 +1 @@\n-a\n+b\n`;
  assert.ok(honest.split("\n")[0]!.length - "diff --git ".length <= MAX_NAMES_LINE, "the worst honest line fits");
  assert.equal(parseDiff(honest).problem, undefined);
  const first = 16_497; // 2 + first + 1 + 2 + second = 33 000 with second = 16 498
  const line = (extra = 0): string => `a/${name(first)} b/${name(first + 1 + extra)}`;
  assert.equal(line().length, MAX_NAMES_LINE);
  assert.equal(splitPair(line()).problem, undefined, "a line of exactly the limit is accepted");
  assert.match(splitPair(line(1)).problem ?? "", /the line of names is 33001 characters, over the limit of 33000/);
  const bin = (extra: number): string => `a/${name(first)} and b/${name(16_494 + extra)}`; // 2 + 16 497 + 5 + 2 + 16 494 + extra = 33 000 + extra
  assert.equal(bin(0).length, MAX_NAMES_LINE);
  assert.equal(binarySides(bin(0)).problem, undefined, "exactly the limit");
  assert.match(binarySides(bin(1)).problem ?? "", /over the limit/);
  assert.match(parseDiff(`diff --git ${line(1)}\n`).problem ?? "", /line 1: the line of names is 33001 characters/);
  const binaryDiff = (n: number): string => `diff --git a/${name(n)} b/${name(n)}\nindex 1111111..2222222 100644\nBinary files a/${name(n)} and b/${name(n)} differ\n`;
  assert.equal(parseDiff(binaryDiff(16_495)).problem, undefined, "the Binary files line has 2 * 16 495 + 9 = 32 999 characters");
  assert.match(parseDiff(binaryDiff(16_496)).problem ?? "", /line 3: the line of names is 33001 characters/);
});

test("the number of ways to split: 32 are accepted, 33 are refused with the reason, never guessed", () => {
  const withSplits = (k: number): string => `a/${"p b/".repeat(k)}q b/r`.replace(/^a\//, "a/"); // k + 1 spaces followed by b/
  const ways = (rest: string): number => reference(rest).length;
  const ok = withSplits(MAX_SPLITS - 1);
  assert.equal(ways(ok), MAX_SPLITS, "the fixture has exactly the limit");
  assert.equal(splitPair(ok).pairs?.length, MAX_SPLITS);
  const over = withSplits(MAX_SPLITS);
  assert.equal(ways(over), MAX_SPLITS + 1);
  assert.match(splitPair(over).problem ?? "", /split in more than 32 ways/);
  assert.match(parseDiff(`diff --git ${over}\n`).problem ?? "", /more than 32 ways/);
  assert.equal(binarySides(`a/x and b/${"y and b/".repeat(MAX_SPLITS - 1)}z`).problem, undefined);
  assert.match(binarySides(`a/x and b/${"y and b/".repeat(MAX_SPLITS + 1)}z`).problem ?? "", /more than 32 ways/);
});

test("a line that cannot be a pair is not counted as many splits: it simply names no pair", () => {
  assert.deepEqual(splitPair(`x${" b/y".repeat(MAX_SPLITS + 8)}`), { pairs: [] }, "no a/ at the start: no candidate, and no refusal for ambiguity");
  assert.deepEqual(splitPair(`a/x${" y".repeat(MAX_SPLITS * 4)}`), { pairs: [] }, "no b/ after any space");
  assert.deepEqual(binarySides(`x${" and y".repeat(MAX_SPLITS + 8)}`), { sides: [] });
  // an unsafe character in a plain name makes it no pair, wherever it is: it must not be counted as many splits either
  assert.deepEqual(splitPair(`a/x${" b/y".repeat(MAX_SPLITS + 8)}\u0001`), { pairs: [] }, "an unsafe character at the end, in the right name");
  assert.deepEqual(splitPair(`a/x\u0001${" b/y".repeat(MAX_SPLITS + 8)}`), { pairs: [] }, "an unsafe character in the left name");
});

test("the size limit comes first, in every entry point", () => {
  const justOver = "é".repeat(MAX_DIFF_BYTES / 2 + 1); // 2 bytes each: one byte over, and it is not a diff at all
  assert.match(parseDiff(justOver).problem ?? "", /over 8388608 bytes/);
  const one = "x".repeat(MAX_DIFF_BYTES + 1);
  assert.match(parseDiff(one).problem ?? "", /^the diff is over 8388608 bytes$/, "one byte over");
  assert.deepEqual(wholeDiffProblems(justOver, { raw: Buffer.alloc(0), numstat: Buffer.alloc(0) }), ["the diff is over 8388608 bytes"]);
  assert.deepEqual(wholeDiffProblems(one, { raw: Buffer.alloc(0), numstat: Buffer.alloc(0) }), ["the diff is over 8388608 bytes"]);
  assert.ok(!wholeDiffProblems("x".repeat(MAX_DIFF_BYTES), { raw: Buffer.alloc(0), numstat: Buffer.alloc(0) }).join("|").includes("over 8388608"), "exactly the limit is read");
  for (const d of [justOver, one]) assert.throws(() => buildEvalBrief(base(d)), (e) => e instanceof ContextError && e.message === "invalid_input: diff is over 8388608 bytes");
  const atLimit = "é".repeat(MAX_DIFF_BYTES / 2);
  assert.match(parseDiff(atLimit).problem ?? "", /line 1: not a git diff line|does not end with a newline/, "exactly the limit is read (and refused as text, not as size)");
  assert.ok(!/over 8388608/.test(parseDiff(atLimit).problem ?? ""));
  // numstat and raw
  const big = Buffer.alloc(MAX_SUMMARY_BYTES + 1, 0x61);
  assert.match(wholeDiffProblems("", { raw: big, numstat: Buffer.alloc(0) })[0] ?? "", /^--raw -z output is over 16777216 bytes$/);
  assert.match(wholeDiffProblems("", { raw: Buffer.alloc(0), numstat: big })[0] ?? "", /^--numstat -z output is over 16777216 bytes$/);
  const atSummary = big.subarray(0, MAX_SUMMARY_BYTES);
  assert.ok(!/over 16777216/.test(wholeDiffProblems("", { raw: atSummary, numstat: Buffer.alloc(0) }).join("|")), "exactly the limit is read");
  assert.ok(!/over 16777216/.test(wholeDiffProblems("", { raw: Buffer.alloc(0), numstat: atSummary }).join("|")));
});
