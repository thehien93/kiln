import { binarySides, keyOf, pathToken, prefixed, splitPair } from "./diff-paths.ts";
import type { Pair } from "./diff-paths.ts";
import { EMPTY_INFO, factsOf, noteHeader } from "./diff-facts.ts";
import type { Facts, Info } from "./diff-facts.ts";

/**
 * An allow-list check of `git diff` text (spec 5.6: the evaluator gets a diff, never a commit message). Every
 * line must be one git prints in a diff, in the order git prints it: `diff --git`, extended headers, `---`/`+++`,
 * then `@@` hunks whose lines are counted against their header. Anything else, in front of, between or after the
 * sections, is refused, so free text cannot ride along. The caller must NOT pass `--binary`: a `GIT binary patch`
 * is refused, because its data lines cannot be checked. Plain `git diff` prints `Binary files ... differ`.
 *
 * Each section must also have a shape git prints (`SHAPES` below): header lines at most once and in git's order, ending
 * in hunks, a `Binary files` line, or a header-only form git really prints. A section cut after any other line is refused.
 *
 * Cut points that look complete cannot be seen. They are derived from `SHAPES`, not listed by hand: every proper prefix of
 * a shape that is itself a shape (and, for a rename or copy, still holds its from/to lines, or the header names two files
 * and the section is refused). `UNSEEN_CUTS` lists them and a test computes them from `SHAPES` and compares. They are:
 * after `new mode` (a mode change), after `similarity index 100%`, `rename|copy from`, `rename|copy to` with or without a
 * mode change in front (a pure rename or copy, while git printed an index line and hunks of a file whose lines were only
 * reordered), after the index line of a new or deleted file (an empty file, while a `Binary files` line or hunks followed),
 * and, outside the headers, between two hunks, before a `\ No newline` marker whose hunk counts are met, between two
 * sections, and the empty diff.
 *
 * So the caller must make sure `git diff` exited 0 and its output was not cut, and proves it with `wholeDiffProblems`
 * (`diff-whole.ts`), which compares every section (status, similarity, paths, modes, blob ids, added and removed counts,
 * binary) with `git diff --numstat -z` and `git diff --raw -z --no-abbrev` of the same change and lists the differences. Each
 * section carries `facts` (what its header says in the terms of `--raw`) for that comparison. The one cut that stays unseen
 * is the loss of the final `\ No newline at end of file` marker of the whole diff: no raw or numstat column reflects it.
 *
 * Limits, applied before any line is read: the diff is at most `MAX_DIFF_BYTES`; a `diff --git` or `Binary files` line is at most
 * `MAX_NAMES_LINE` characters and may split into at most `MAX_SPLITS` ways (`diff-paths.ts`: the splitting is linear, and
 * the reasons for the numbers are there). A diff over a limit is refused with the reason, never read in part.
 * What the whole-diff check does not prove is listed in `diff-whole.ts` (`NOT_PROVED`).
 *
 * The paths of one section must agree: the `diff --git` names with `---`, `+++`, `rename`, `copy` and `Binary files`.
 * What it cannot see (L20): hunk lines are code, the text after the closing `@@` is git's function-context
 * guess from the implementer's file, and a file name is whatever the implementer chose. All of them are data; the
 * brief puts the diff in a fence and never reads them as instructions.
 */
const HEADERS: readonly { token: string; re: RegExp }[] = [
  { token: "idx", re: /^index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: [0-7]{6})?$/ },
  { token: "oldmode", re: /^old mode [0-7]{6}$/ },
  { token: "newmode", re: /^new mode [0-7]{6}$/ },
  { token: "filemode", re: /^(?:deleted|new) file mode [0-7]{6}$/ },
  { token: "sim100", re: /^similarity index 100%$/ },
  { token: "sim", re: /^similarity index \d{1,3}%$/ },
];
/**
 * The shapes of one section, as the sequence of its lines (`diff --git` and the hunk lines left out). Derived from real
 * `git diff` output in `diff-lines-shapes.test.ts` (mode change, with and without content; rename and copy, pure, with
 * edits, with reordered lines, with mode change; empty file added or deleted; symlink, submodule, binary; names git
 * quotes). Each line appears at most once and in this order, so a header that git prints twice or out of order is refused.
 *
 *   header only:  oldmode newmode | [oldmode newmode] sim100 from to | filemode idx
 *   with content: [oldmode newmode] [sim|sim100 from to] idx ( --- +++ hunk+ | Binary files )  or  filemode idx ( ... )
 *
 * `filemode` is `new file mode` or `deleted file mode`: every shape treats them alike, and a section with both has two
 * `filemode` tokens, which no shape has. `sim100` is a similarity of 100%: git prints it for a pure rename or copy, and
 * also with an index line and hunks when the file only had lines reordered.
 */
const MODE = ["oldmode", "newmode"];
const move = (sim: string): string[] => [sim, "from", "to"];
const CONTENT_TAILS = [["idx", "---", "+++", "hunk"], ["idx", "bin"]];
const CONTENT_FRONTS = [[], MODE, ["filemode"], move("sim"), move("sim100"), [...MODE, ...move("sim")], [...MODE, ...move("sim100")]];
export const SHAPES: ReadonlySet<string> = new Set([
  MODE, move("sim100"), [...MODE, ...move("sim100")], ["filemode", "idx"],
  ...CONTENT_FRONTS.flatMap((front) => CONTENT_TAILS.map((tail) => [...front, ...tail])),
].map((tokens) => tokens.join(" ")));
/** The header-only prefixes of a shape that look like a whole section when the diff is cut there (derived and checked in `diff-lines-shapes.test.ts`). */
export const UNSEEN_CUTS: readonly string[] = ["oldmode newmode", "sim100 from to", "oldmode newmode sim100 from to", "filemode idx"];
// `[^\n]`, not `.`: a line never holds \n (the diff is split on it), and `.` would skip \r, U+2028 and U+2029. The text after `@@` may hold U+2028/9 but not \r.
const RENAME = /^(rename|copy) (from|to) ([^\n]+)$/;
const BINARY = /^Binary files ([^\n]+) differ$/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: [^\r]*)?$/;
const NO_NEWLINE = "\\ No newline at end of file";

export type DiffSection = {
  /** The name after the change, on one line: quoted when it holds control or line-separating characters or bytes that are not valid UTF-8. */
  file: string;
  text: string;
  /** Changed lines, the columns of `git diff --numstat` for this file: `+` lines and `-` lines of its hunks. */
  added: number;
  removed: number;
  /** A `Binary files` line (`-` `-` in numstat). */
  binary: boolean;
  /** The section has an `index` line: content differs. A section without one (mode change, pure rename or copy) cannot say whether the file is binary, and numstat prints `-` `-` for a binary file there. */
  contentChanged: boolean;
  /** What the header says in the terms of `git diff --raw`: `wholeDiffProblems` compares it with the real output. */
  facts: Facts;
};
type Phase = "start" | "ext" | "new" | "body" | "done";
type Move = { kind: "rename" | "copy"; from: string | null; to: string | null };
type State = { phase: Phase; tokens: string[]; info: Info; cands: Pair[]; move: Move | null; hunk: { old: number; new: number } | null; lastHunk: boolean; added: number; removed: number; sections: DiffSection[]; from: number };

/** Drop the readings of `diff --git` that a later line contradicts. An empty list is refused when the section closes. */
const keep = (s: State, f: (p: Pair) => boolean): void => {
  s.cands = s.cands.filter(f);
};

function moveLine(s: State, kind: string, side: string, token: string): string | undefined {
  const bytes = pathToken(token);
  if (bytes === undefined) return "rename or copy path is not a valid git path";
  const m = s.move ?? { kind: kind as Move["kind"], from: null, to: null };
  const slot = side === "from" ? "from" : "to";
  if (m.kind !== kind || m[slot] !== null) return "repeated or mixed rename and copy lines";
  s.move = { ...m, [slot]: keyOf(bytes) };
  s.tokens.push(slot);
  return undefined;
}

function extHeader(s: State, line: string): string | undefined {
  const h = HEADERS.find((x) => x.re.test(line));
  if (h !== undefined) {
    s.tokens.push(h.token);
    s.info = noteHeader(s.info, h.token, line);
    return undefined;
  }
  const r = RENAME.exec(line);
  if (r !== null) return moveLine(s, r[1]!, r[2]!, r[3]!);
  const b = BINARY.exec(line);
  if (b !== null) return binaryProblem(s, b[1]!);
  return "not a git diff line";
}

function binaryProblem(s: State, rest: string): string | undefined {
  const split = binarySides(rest);
  if (split.problem !== undefined) return split.problem;
  const sides = split.sides;
  keep(s, (c) => sides.some((x) => (x.a === null || x.a === c.a) && (x.b === null || x.b === c.b)));
  s.tokens.push("bin");
  s.phase = "done";
  return undefined;
}

function startSection(s: State, line: string, i: number, lines: readonly string[]): string | undefined {
  if (s.phase === "new") return "a `---` line must be followed by `+++`";
  if (s.phase !== "start") {
    const p = closeSection(s, lines, i);
    if (p !== undefined) return p;
  }
  const split = splitPair(line.slice("diff --git ".length));
  if (split.problem !== undefined) return split.problem;
  s.cands = split.pairs;
  s.move = null;
  s.tokens = [];
  s.info = EMPTY_INFO;
  s.added = 0;
  s.removed = 0;
  s.phase = "ext";
  s.from = i;
  return s.cands.length === 0 ? "diff --git does not name a/<path> and b/<path>" : undefined;
}

/**
 * Git writes two different names in `diff --git` only for a rename or a copy, and those carry from/to lines. So a
 * section without them has two equal names (the split is unique, by length), and a section with them takes its
 * names from them and the header must say the same. Anything that still has no single reading is refused.
 */
function closeSection(s: State, lines: readonly string[], end: number): string | undefined {
  const shape = s.tokens.join(" ");
  if (!SHAPES.has(shape)) return `this section is not a shape git prints (its lines, in order: ${shape === "" ? "none" : shape})`;
  const m = s.move;
  const same = s.cands.filter((c) => (m === null ? c.a === c.b : c.a === m.from && c.b === m.to));
  if (same.length === 0) return "the paths of this section do not agree: diff --git, ---, +++, rename, copy and Binary files must name the same files, and different names need rename or copy lines";
  // At most one reading is left: the readings differ in where the first name ends, so their `a` names differ
  // in length, and a section needs `a` equal to one fixed name (b, or the rename/copy source).
  s.sections.push({ file: same[0]!.label, text: `${lines.slice(s.from, end).join("\n")}\n`, added: s.added, removed: s.removed, binary: s.tokens.includes("bin"), contentChanged: s.tokens.includes("idx"), facts: factsOf(s.info, m === null ? null : m.kind, same[0]!.a, same[0]!.b, s.tokens.includes("hunk") || s.tokens.includes("bin")) });
  return undefined;
}

function fileLine(s: State, line: string): string | undefined {
  const token = line.slice(4).replace(/\t$/, "");
  if (s.phase === "ext" && line.startsWith("--- ")) {
    const a = prefixed(token, "a/");
    if (a === undefined) return "`---` is not followed by a valid a/<path> or /dev/null";
    if (a !== null) keep(s, (c) => c.a === keyOf(a));
    s.tokens.push("---");
    s.phase = "new";
    return undefined;
  }
  if (s.phase === "new" && line.startsWith("+++ ")) {
    const b = prefixed(token, "b/");
    if (b === undefined) return "`+++` is not followed by a valid b/<path> or /dev/null";
    if (b !== null) keep(s, (c) => c.b === keyOf(b));
    s.tokens.push("+++");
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
    if (c === "+") s.added++;
    if (c === "-") s.removed++;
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
  if (s.tokens[s.tokens.length - 1] !== "hunk") s.tokens.push("hunk");
  return undefined;
}

/** The largest diff any entry point reads (`parseDiff`, `wholeDiffProblems`, `buildEvalBrief`); it is checked before a line is read. */
export const MAX_DIFF_BYTES = 8 * 1024 * 1024;

/** The sections of a valid diff, or the reason the first offending line is not git diff text. */
export function parseDiff(diff: string): { problem: string; sections?: undefined } | { problem?: undefined; sections: DiffSection[] } {
  if (Buffer.byteLength(diff, "utf8") > MAX_DIFF_BYTES) return { problem: `the diff is over ${MAX_DIFF_BYTES} bytes` };
  if (diff === "") return { sections: [] };
  const lines = diff.split("\n");
  if (lines.pop() !== "") return { problem: "does not end with a newline" };
  const s: State = { phase: "start", tokens: [], info: EMPTY_INFO, cands: [], move: null, hunk: null, lastHunk: false, added: 0, removed: 0, sections: [], from: 0 };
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
  const closed = closeSection(s, lines, lines.length);
  if (closed !== undefined) return { problem: closed };
  return { sections: s.sections };
}

/** Reason the diff is not plain git diff text, or undefined when it is. */
export function diffProblem(diff: string): string | undefined {
  return parseDiff(diff).problem;
}
