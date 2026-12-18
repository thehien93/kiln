// The test declarations of one file that are VISIBLE: not inside a comment or a disabled region (L55, review of PR #89, B2).
// The diff check compares the visible declarations of the base text with those of the head text, so deleting a `*/`, an
// `=end` or a closing triple quote is found whichever line caused it. This is not a parser: it errs towards "hidden" in
// the head and towards "visible" in the base, because a wrong answer there is an extra fact for a person, never a miss.
// Unterminated regions are not regions (the file would not compile or run), so a stray `/*` does not blank a file.

export type Declaration = { key: string; line: number };
export type Scanned = { visible: Declaration[]; all: string[] }; // `all`: the key of every declaration, hidden or not

/** A declaration of a test case: JS and Ruby calls (`it("a"`, `it "a"`), Python, Go, PHP and Java forms. */
const DECLARATION =
  /(?<![\w$.])(?:it|test|specify|scenario|example)(?:\.\w+)*\s*[("'`]|(?<![\w$])def\s+test_\w*|(?<![\w$])func\s+Test\w+|(?<![\w$])function\s+test\w*|@(?:Test|ParameterizedTest|RepeatedTest)\b|#\[(?:Test|test)\]|\[(?:Test|TestMethod|Fact|Theory|TestCase)\b|(?<![\w$.])void\s+test\w+\s*\(/g;
const KEY_LENGTH = 60;
const HASH_COMMENT = /\.(?:py|rb|php|pl|sh|r|ya?ml)$/i;
const SLASH_COMMENT = /\.(?!py$|rb$|sh$|pl$|r$|ya?ml$)\w+$/i;
const TRIPLE = /\.py$/i;

type State = { block: boolean; triple: string | null; begin: boolean; ifDepth: number }; // ifDepth -1: not in a `#if false` region
type Off = { block: boolean; triple: boolean; begin: boolean; ifFalse: boolean }; // region kinds that are not read (they never closed)
const FRESH = (): State => ({ block: false, triple: null, begin: false, ifDepth: -1 });

function declarationsOf(visibleLine: string, lineNo: number): Declaration[] {
  const out: Declaration[] = [];
  DECLARATION.lastIndex = 0;
  for (let m = DECLARATION.exec(visibleLine); m !== null; m = DECLARATION.exec(visibleLine)) {
    out.push({ key: visibleLine.slice(m.index, m.index + KEY_LENGTH).replace(/\s+/g, " ").trim(), line: lineNo });
  }
  return out;
}

/** The end index (exclusive) of the string that starts at `i` on this line, or -1 when it does not close on the line. */
function stringEnd(line: string, i: number): number {
  const q = line[i];
  for (let j = i + 1; j < line.length; j++) {
    if (line[j] === "\\") j++;
    else if (line[j] === q) return j + 1;
  }
  return -1;
}

/** A whole line that a region hides, or undefined when the line is code. Updates the region state. */
function wholeLine(line: string, state: State, off: Off): string | undefined {
  const blank = " ".repeat(line.length);
  if (state.begin) {
    if (/^=end\b/.test(line)) state.begin = false;
    return blank;
  }
  if (!off.begin && /^=begin\b/.test(line)) {
    state.begin = true;
    return blank;
  }
  if (off.ifFalse) return undefined;
  if (state.ifDepth >= 0) {
    if (/^\s*#\s*if/i.test(line)) state.ifDepth++;
    else if (/^\s*#\s*endif/i.test(line)) state.ifDepth--;
    return blank;
  }
  if (/^\s*#\s*if\s*\(?\s*(?:0|false)\s*\)?\s*(?:\/\/.*)?$/i.test(line)) {
    state.ifDepth = 0;
    return blank;
  }
  return undefined;
}

/** `line` with every hidden character (comment, disabled region) replaced by a space. Updates the region state. */
function hide(path: string, line: string, state: State, off: Off): string {
  const whole = wholeLine(line, state, off);
  if (whole !== undefined) return whole;
  const out = line.split("");
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < out.length; k++) out[k] = " ";
  };
  const failed = new Set<string>(); // quotes with no closer on this line: not tried again, so the time stays linear
  let i = 0;
  while (i >= 0 && i < line.length) {
    if (state.block || state.triple !== null) {
      const closer = state.block ? "*/" : (state.triple as string);
      const end = line.indexOf(closer, i);
      blank(i, end === -1 ? line.length : end + closer.length);
      if (end === -1) break;
      state.block = false;
      state.triple = null;
      i = end + closer.length;
    } else i = codeStep(path, line, i, state, off, blank, failed);
  }
  return out.join("");
}

/** One step over code at `i`. Returns the next index, or -1 when the rest of the line is a comment. */
function codeStep(path: string, line: string, i: number, state: State, off: Off, blank: (a: number, b: number) => void, failed: Set<string>): number {
  const c = line[i] as string;
  if (TRIPLE.test(path) && !off.triple && (line.startsWith('"""', i) || line.startsWith("\'\'\'", i))) {
    state.triple = line.slice(i, i + 3);
    blank(i, i + 3);
    return i + 3;
  }
  if (c === '"' || c === "'" || c === "`") {
    if (failed.has(c)) return i + 1;
    const end = stringEnd(line, i);
    if (end === -1) failed.add(c);
    return end === -1 ? i + 1 : end;
  }
  if ((c === "/" && line[i + 1] === "/" && SLASH_COMMENT.test(path) && line[i - 1] !== ":") || (c === "#" && HASH_COMMENT.test(path) && line[i + 1] !== "[")) {
    blank(i, line.length);
    return -1;
  }
  if (c === "/" && line[i + 1] === "*" && !off.block) {
    state.block = true;
    blank(i, i + 2);
    return i + 2;
  }
  return i + 1;
}

function run(path: string, text: string, off: Off): { scanned: Scanned; state: State } {
  const state = FRESH();
  const scanned: Scanned = { visible: [], all: [] };
  text.split("\n").forEach((line, idx) => {
    scanned.visible.push(...declarationsOf(hide(path, line, state, off), idx + 1));
    scanned.all.push(...declarationsOf(line, idx + 1).map((d) => d.key));
  });
  return { scanned, state };
}

/** The declarations of `text`, visible and all. A kind of region that is still open at the end of the file is not a region. */
export function scanDeclarations(path: string, text: string): Scanned {
  const off: Off = { block: false, triple: false, begin: false, ifFalse: false };
  for (let pass = 0; pass < 5; pass++) {
    const { scanned, state } = run(path, text, off);
    const open = {
      block: state.block && !off.block, triple: state.triple !== null && !off.triple, begin: state.begin && !off.begin, ifFalse: state.ifDepth >= 0 && !off.ifFalse,
    };
    if (!open.block && !open.triple && !open.begin && !open.ifFalse) return scanned;
    off.block ||= open.block;
    off.triple ||= open.triple;
    off.begin ||= open.begin;
    off.ifFalse ||= open.ifFalse;
  }
  return run(path, text, off).scanned;
}

/** How many of each key. */
export function countKeys(list: readonly Declaration[]): Map<string, { count: number; line: number }> {
  const out = new Map<string, { count: number; line: number }>();
  for (const d of list) {
    const e = out.get(d.key);
    if (e === undefined) out.set(d.key, { count: 1, line: d.line });
    else e.count += 1;
  }
  return out;
}

/** Marks that can change which declarations are visible: a declaration, or the start or end of a region. */
export const REGION_MARKER = /\/\*|\*\/|^=begin|^=end|"""|'''|^\s*#\s*(?:if|else|elif|endif)\b/;
export const hasDeclaration = (line: string): boolean => {
  DECLARATION.lastIndex = 0;
  return DECLARATION.test(line);
};
