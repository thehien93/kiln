import { binarySides, pathToken, prefixed, splitPair } from "./diff-paths.ts";
import type { Pair } from "./diff-paths.ts";

/**
 * An allow-list check of `git diff` text (spec 5.6: the evaluator gets a diff, never a commit message). Every
 * line must be one git prints in a diff, in the order git prints it: `diff --git`, extended headers, `---`/`+++`,
 * then `@@` hunks whose lines are counted against their header. Anything else, in front of, between or after the
 * sections, is refused, so free text cannot ride along. The caller must NOT pass `--binary`: a `GIT binary patch`
 * is refused, because its data lines cannot be checked. Plain `git diff` prints `Binary files ... differ`.
 *
 * The paths of one section must agree: the `diff --git` names with `---`, `+++`, `rename`, `copy` and `Binary files`.
 * What it cannot see (L20): hunk lines are code, the text after the closing `@@` is git's function-context
 * guess from the implementer's file, and a file name is whatever the implementer chose. All of them are data; the
 * brief puts the diff in a fence and never reads them as instructions.
 */
const HEADERS: readonly RegExp[] = [
  /^index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: [0-7]{6})?$/,
  /^(?:old|new) mode [0-7]{6}$/,
  /^(?:deleted|new) file mode [0-7]{6}$/,
  /^similarity index \d{1,3}%$/,
];
const RENAME = /^(rename|copy) (from|to) (.+)$/;
const BINARY = /^Binary files (.+) differ$/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/;
const NO_NEWLINE = "\\ No newline at end of file";

export type DiffSection = { /** Decoded path of the file after the change. */ file: string; text: string };
type Phase = "start" | "ext" | "new" | "body" | "done";
type State = { phase: Phase; cands: Pair[]; hunk: { old: number; new: number } | null; lastHunk: boolean; sections: DiffSection[]; from: number };

const keep = (s: State, f: (p: Pair) => boolean): boolean => {
  s.cands = s.cands.filter(f);
  return s.cands.length > 0;
};

function extHeader(s: State, line: string): string | undefined {
  if (HEADERS.some((r) => r.test(line))) return undefined;
  const r = RENAME.exec(line);
  if (r !== null) {
    const p = pathToken(r[3]!);
    return p !== undefined && keep(s, (c) => (r[2] === "from" ? c.a : c.b) === p) ? undefined : "rename or copy path does not match diff --git";
  }
  const b = BINARY.exec(line);
  if (b !== null) {
    return binaryProblem(s, b[1]!);
  }
  return "not a git diff line";
}

function binaryProblem(s: State, rest: string): string | undefined {
  const sides = binarySides(rest);
  const ok = keep(s, (c) => sides.some((x) => (x.a === null || x.a === c.a) && (x.b === null || x.b === c.b)));
  if (!ok) return "Binary files paths do not match diff --git";
  s.phase = "done";
  return undefined;
}

function startSection(s: State, line: string, i: number, lines: readonly string[]): string | undefined {
  if (s.phase !== "start") closeSection(s, lines, i);
  s.cands = splitPair(line.slice("diff --git ".length));
  s.phase = "ext";
  s.from = i;
  return s.cands.length === 0 ? "diff --git does not name a/<path> and b/<path>" : undefined;
}

function closeSection(s: State, lines: readonly string[], end: number): void {
  const last = s.cands[0];
  s.sections.push({ file: last?.b ?? "", text: `${lines.slice(s.from, end).join("\n")}\n` });
}

function fileLine(s: State, line: string): string | undefined {
  const token = line.slice(4).replace(/\t$/, "");
  if (s.phase === "ext" && line.startsWith("--- ")) {
    const a = prefixed(token, "a/");
    if (a === undefined || (a !== null && !keep(s, (c) => c.a === a))) return "`---` path does not match diff --git";
    s.phase = "new";
    return undefined;
  }
  if (s.phase === "new" && line.startsWith("+++ ")) {
    const b = prefixed(token, "b/");
    if (b === undefined || (b !== null && !keep(s, (c) => c.b === b))) return "`+++` path does not match diff --git";
    s.phase = "body";
    return undefined;
  }
  return "not a git diff line";
}

function hunkLine(s: State, line: string): "taken" | "ended" | string {
  const h = s.hunk!;
  if (line === NO_NEWLINE && s.lastHunk) { s.lastHunk = false; return "taken"; }
  const c = line[0];
  if (c === " " || c === "-" || c === "+") {
    if (c !== "+") h.old--;
    if (c !== "-") h.new--;
    s.lastHunk = true;
    return "taken";
  }
  if (h.old !== 0 || h.new !== 0) return "hunk lines do not match the counts of its header";
  s.hunk = null;
  s.lastHunk = false;
  return "ended";
}

function lineProblem(s: State, line: string, i: number, lines: readonly string[]): string | undefined {
  if (line === "GIT binary patch") return "a binary patch (git diff --binary) is not supported: pass plain `git diff`, which prints `Binary files ... differ`";
  if (line.startsWith("diff --git ")) return startSection(s, line, i, lines);
  if (s.phase === "start") return "the diff must start with `diff --git`";
  if (s.phase === "done") return "not a git diff line";
  if (line.startsWith("--- ") || line.startsWith("+++ ")) return fileLine(s, line);
  if (s.phase === "ext") return extHeader(s, line);
  if (s.phase === "new") return "a `---` line must be followed by `+++`";
  const h = HUNK.exec(line);
  if (h === null) return "not a git diff line";
  s.hunk = { old: Number(h[1] ?? 1), new: Number(h[2] ?? 1) };
  return undefined;
}

/** The sections of a valid diff, or the reason the first offending line is not git diff text. */
export function parseDiff(diff: string): { problem: string; sections?: undefined } | { problem?: undefined; sections: DiffSection[] } {
  if (diff === "") return { sections: [] };
  const lines = diff.split("\n");
  if (lines.pop() !== "") return { problem: "does not end with a newline" };
  const s: State = { phase: "start", cands: [], hunk: null, lastHunk: false, sections: [], from: 0 };
  for (const [i, line] of lines.entries()) {
    if (s.hunk !== null) {
      const r = hunkLine(s, line);
      if (r === "taken") continue;
      if (r !== "ended") return { problem: `line ${i + 1}: ${r}` };
    }
    const p = lineProblem(s, line, i, lines);
    if (p !== undefined) return { problem: `line ${i + 1}: ${p}` };
  }
  if (s.hunk !== null && (s.hunk.old !== 0 || s.hunk.new !== 0)) return { problem: "ends inside a hunk whose header counts are not met" };
  if (s.phase === "new") return { problem: "ends after a `---` line" };
  closeSection(s, lines, lines.length);
  return { sections: s.sections };
}

/** Reason the diff is not plain git diff text, or undefined when it is. */
export function diffProblem(diff: string): string | undefined {
  return parseDiff(diff).problem;
}
