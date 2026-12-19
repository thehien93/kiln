// The test declarations of one file that are VISIBLE: not inside a comment, a string or a disabled region (L55, review of
// PR #89, B2 and B4). The diff check compares the visible declarations of the base text with those of the head text, so
// deleting a `*/`, an `=end` or a closing triple quote, or wrapping tests in a comment, a string or `if False:`, is found
// whichever line caused it. This is not a parser: where a text can be read two ways it is read BOTH ways (`Reading`)
// and the caller reports the union (L66). It errs towards extra facts for a person, never towards a miss.
//   strict:  a region that never closes hides everything to the end of the file; `#if NAME` hides its block (the symbol
//            may be undefined).
//   lenient: a region that never closes opens nothing (the file would not compile); `#if NAME` is code.
// Not read, named in kit/lint-scaffolds/README.md: comment syntaxes other than C-like, hash and Ruby/Python ones.

export type Declaration = { key: string; line: number };
export type Scanned = { visible: Declaration[]; all: string[] }; // `all`: the key of every declaration, hidden or not
export type Reading = "strict" | "lenient";

/** A declaration of a test case: JS and Ruby calls (`it("a"`, `it "a"`), Python, Go, Swift, PHP, Rust, C# and Java forms. */
const DECLARATION =
  /(?<![\w$.])(?:it|test|specify|scenario|example)(?:\.\w+)*\s*[("'`]|(?<![\w$])def\s+test_\w*|(?<![\w$])func\s+[Tt]est\w+|(?<![\w$])function\s+test\w*|@(?:Test|ParameterizedTest|RepeatedTest)\b|#\[(?:Test|test)\]|\[(?:Test|TestMethod|Fact|Theory|TestCase)\b|(?<![\w$.])void\s+test\w+\s*\(/g;
const KEY_LENGTH = 60;
const HASH_COMMENT = /\.(?:py|rb|php|pl|pm|t|sh|bash|zsh|r|ya?ml|exs?|cr|coffee|jl|nim|toml)$/i;
const DASH_COMMENT = /\.(?:lua|hs|elm|sql|adb|ads)$/i;
const SLASH_COMMENT = /\.(?!py$|rb$|sh$|bash$|zsh$|pl$|pm$|t$|r$|ya?ml$|exs?$|cr$|coffee$|jl$|nim$|toml$|lua$|hs$|elm$|sql$|adb$|ads$|ml$|mli$|fsx?$|fsi$)\w+$/i;
/** Block comment delimiters by language; the C-like pair is the default. */
const DELIMS: [RegExp, string, string][] = [[/\.(?:hs|elm)$/i, "{-", "-}"], [/\.(?:mli?|fsx?|fsi|re|rei)$/i, "(*", "*)"], [/\.lua$/i, "--[[", "]]"]];
const delimsOf = (path: string): [string, string] => {
  const d = DELIMS.find(([re]) => re.test(path));
  return d === undefined ? ["/*", "*/"] : [d[1], d[2]];
};
const POD = /\.(?:pl|pm|t)$/i; // `=pod` ... `=cut`
const TRIPLE_DOUBLE = /\.(?:py|java|kts?|swift|scala|sc|groovy|dart|cs|jl)$/i; // `"""` opens a multi-line string (Java text block, Kotlin raw, Swift, Scala, C# raw)
const TRIPLE_SINGLE = /\.(?:py|dart|groovy)$/i;
const VERBATIM = /\.cs$/i; // @"..." and $@"..." span lines, `""` is a quote inside
const RUST_RAW = /\.rs$/i; // r"...", r#"..."#, br##"..."##
const RUST_OPEN = /^b?r(#*)"/;
const NESTED_COMMENTS = /\.(?:rs|kts?|swift|scala|sc|d|hs|elm|mli?|fsx?|fsi|re|rei)$/i; // `/* /* */ */` nests
const TEMPLATE = /\.(?:[cm]?[jt]sx?|go)$/i; // a backtick string can span lines
const HEREDOC_LANG = /\.(?:rb|php|pl|sh)$/i;
const PREPROCESSOR = /\.(?:cs|c|h|cc|cpp|hpp|m|mm)$/i; // `#if` is a directive here, not a comment
const PYTHON = /\.py$/i;

type Frame = { indent: number; kind: "def" | "class" };
type State = {
  block: number; triple: string | null; begin: boolean; cond: number; tpl: boolean; heredoc: string | null; end: boolean; pyHide: number | null; stack: Frame[]; verb: boolean;
  line: number; blockAt: string; close: number; open: number; // positions of the next `*/` and `/*` on this line, looked up once so a long line stays linear
}; // cond: -1 = not in a conditional region, else its `#if` nesting depth
const FRESH = (): State => ({ block: 0, triple: null, begin: false, cond: -1, tpl: false, heredoc: null, end: false, pyHide: null, stack: [], verb: false, line: 0, blockAt: "", close: -2, open: -2 });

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

const COND_OPEN = /^\s*#\s*if(?:n?def)?\b/i;
const COND_FALSE = /^\s*#\s*if\s*\(?\s*(?:0|false)\s*\)?\s*(?:\/\/.*)?$/i;

/** A whole line that a line-based region hides, or undefined when the line is code. Updates the region state. */
function wholeLine(path: string, line: string, st: State, off: Set<string>, reading: Reading): string | undefined {
  const blank = " ".repeat(line.length);
  if (st.end) return blank;
  if (st.begin) {
    if (POD.test(path) ? /^=cut\b/.test(line) : /^=end\b/.test(line)) st.begin = false;
    return blank;
  }
  if (!off.has("begin") && (POD.test(path) ? /^=[a-zA-Z]/.test(line) && !/^=cut\b/.test(line) : /^=begin\b/.test(line))) {
    st.begin = true;
    return blank;
  }
  if (st.heredoc !== null) {
    if (line.trim() === st.heredoc) st.heredoc = null;
    return blank;
  }
  if (PREPROCESSOR.test(path) && !off.has("cond")) {
    if (st.cond >= 0) {
      if (COND_OPEN.test(line)) st.cond++;
      else if (/^\s*#\s*endif/i.test(line)) st.cond--;
      return blank;
    }
    if (COND_FALSE.test(line) || (reading === "strict" && COND_OPEN.test(line))) {
      st.cond = 0;
      return blank;
    }
  }
  return pythonLine(path, line, st) ? blank : undefined;
}

/** Python: a block under `if False:` or inside a function that is not a test class is not collected. True when the line is hidden. */
function pythonLine(path: string, line: string, st: State): boolean {
  if (!PYTHON.test(path) || line.trim() === "" || /^\s*#/.test(line)) return st.pyHide !== null && line.trim() === "";
  const indent = line.length - line.trimStart().length;
  if (st.pyHide !== null && indent > st.pyHide) return true;
  st.pyHide = null;
  while (st.stack.length > 0 && (st.stack[st.stack.length - 1] as Frame).indent >= indent) st.stack.pop();
  if (/^\s*(?:if|while)\s+(?:False|0|None)\s*:\s*(?:#.*)?$/.test(line)) st.pyHide = indent;
  const parent = st.stack[st.stack.length - 1];
  const def = /^\s*(?:async\s+)?def\s+/.test(line);
  if (def || /^\s*class\s/.test(line)) st.stack.push({ indent, kind: def ? "def" : "class" });
  return def && parent?.kind === "def" && /def\s+test_/.test(line); // a def inside a def is not collected
}

/** `line` with every hidden character (comment, string region, disabled region) replaced by a space. Updates the region state. */
function hide(path: string, line: string, st: State, off: Set<string>, reading: Reading): string {
  const whole = wholeLine(path, line, st, off, reading);
  if (whole !== undefined) return whole;
  st.close = -2;
  st.open = -2;
  const out = line.split("");
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < out.length; k++) out[k] = " ";
  };
  const failed = new Set<string>(); // quotes with no closer on this line: not tried again, so the time stays linear
  let i = 0;
  while (i >= 0 && i < line.length) i = step(path, line, i, st, off, blank, failed);
  const code = out.join("");
  if (HEREDOC_LANG.test(path) && !off.has("heredoc")) {
    const h = /<<[-~]?\s*(['"]?)([A-Za-z_]\w*)\1|<<<\s*(['"]?)([A-Za-z_]\w*)\3/.exec(code);
    if (h !== null) st.heredoc = h[2] ?? h[4] ?? null;
  }
  if (!st.end && endsFile(path, line)) st.end = true;
  return code;
}

/** Everything after these lines is not code: `__END__` and `__DATA__` (Ruby, Perl), `__halt_compiler();` and a top-level `exit;`, `die;` or `return;` (PHP). */
function endsFile(path: string, line: string): boolean {
  if (/\.(?:rb|pl)$/i.test(path)) return /^__(?:END|DATA)__\s*$/.test(line);
  return /\.php$/i.test(path) && (/__halt_compiler\s*\(\s*\)\s*;/i.test(line) || /^(?:exit|die|return)\b[^;{]*;\s*(?:(?:\/\/|#).*)?$/i.test(line));
}

/** Opens a multi-line string at `i` (sets st.triple to its closer and returns the opener's length), or returns 0. */
function openMultiline(path: string, line: string, i: number, st: State): number {
  st.verb = false;
  if (TRIPLE_DOUBLE.test(path) && line.startsWith('"""', i)) {
    st.triple = '"""';
    return 3;
  }
  if (TRIPLE_SINGLE.test(path) && line.startsWith("'''", i)) {
    st.triple = "'''";
    return 3;
  }
  if (VERBATIM.test(path) && (line.startsWith('@"', i) || line.startsWith('$@"', i) || line.startsWith('@$"', i))) {
    st.triple = '"';
    st.verb = true;
    return line.indexOf('"', i) - i + 1;
  }
  if (RUST_RAW.test(path) && !/[\w$]/.test(line[i - 1] ?? " ")) {
    const m = RUST_OPEN.exec(line.slice(i, i + 40));
    if (m === null) return 0;
    st.triple = `"${m[1]}`;
    return m[0].length;
  }
  return 0;
}

/** The index just after the closer of the open multi-line string, or -1 when it does not end on this line. */
function closerAt(line: string, i: number, st: State): number {
  const closer = st.triple as string;
  if (!st.verb) {
    const end = line.indexOf(closer, i);
    return end === -1 ? -1 : end + closer.length;
  }
  for (let at = line.indexOf('"', i); at !== -1; at = line.indexOf('"', at + 2)) {
    if (line[at + 1] !== '"') return at + 1;
  }
  return -1;
}

/** One step over text at `i`. Returns the next index, or -1 when the rest of the line is a comment or hidden. */
function step(path: string, line: string, i: number, st: State, off: Set<string>, blank: (a: number, b: number) => void, failed: Set<string>): number {
  if (st.block > 0) return closeBlock(path, line, i, st, blank);
  if (st.triple !== null) {
    const end = closerAt(line, i, st);
    blank(i, end === -1 ? line.length : end);
    if (end === -1) return -1;
    st.triple = null;
    return end;
  }
  if (st.tpl) {
    const end = backtickEnd(line, i);
    blank(i, end === -1 ? line.length : end);
    if (end === -1) return -1;
    st.tpl = false;
    return end;
  }
  const c = line[i] as string;
  const opened = off.has("triple") ? 0 : openMultiline(path, line, i, st);
  if (opened > 0) {
    blank(i, i + opened);
    return i + opened;
  }
  if (c === '"' || c === "'" || c === "`") return quote(path, line, i, c, st, off, blank, failed);
  const [open] = delimsOf(path);
  if (line.startsWith(open, i) && !off.has("block") && !off.has(`block:${st.line}:${i}`)) {
    st.block = 1;
    st.blockAt = `block:${st.line}:${i}`;
    blank(i, i + open.length);
    return i + open.length;
  }
  if (
    (c === "/" && line[i + 1] === "/" && SLASH_COMMENT.test(path) && line[i - 1] !== ":") || (c === "#" && HASH_COMMENT.test(path) && line[i + 1] !== "[") ||
    (c === "-" && line[i + 1] === "-" && DASH_COMMENT.test(path))
  ) {
    blank(i, line.length);
    return -1;
  }
  return i + 1;
}

/** Inside a block comment: find the next `*\/` (and, in languages whose comments nest, the next `/*`). */
function closeBlock(path: string, line: string, i: number, st: State, blank: (a: number, b: number) => void): number {
  const nested = NESTED_COMMENTS.test(path);
  const [opener, closer] = delimsOf(path);
  if (st.close === -2 || (st.close !== -1 && st.close < i)) st.close = line.indexOf(closer, i);
  if (nested && (st.open === -2 || (st.open !== -1 && st.open < i))) st.open = line.indexOf(opener, i);
  const close = st.close;
  const open = nested ? st.open : -1;
  if (open !== -1 && (close === -1 || open < close)) {
    st.block++;
    blank(i, open + opener.length);
    return open + opener.length;
  }
  blank(i, close === -1 ? line.length : close + closer.length);
  if (close === -1) return -1;
  st.block--;
  return close + closer.length;
}

function backtickEnd(line: string, from: number): number {
  for (let j = from; j < line.length; j++) {
    if (line[j] === "\\") j++;
    else if (line[j] === "`") return j + 1;
  }
  return -1;
}

function quote(path: string, line: string, i: number, c: string, st: State, off: Set<string>, blank: (a: number, b: number) => void, failed: Set<string>): number {
  if (failed.has(c)) return i + 1;
  const end = stringEnd(line, i);
  if (end !== -1) return end;
  failed.add(c);
  if (c === "`" && TEMPLATE.test(path) && !off.has("tpl")) {
    st.tpl = true; // a template or raw string that goes on in the next lines
    blank(i, line.length);
    return -1;
  }
  return i + 1;
}

function run(path: string, text: string, off: Set<string>, reading: Reading): { scanned: Scanned; open: string[] } {
  const st = FRESH();
  const scanned: Scanned = { visible: [], all: [] };
  text.split("\n").forEach((line, idx) => {
    st.line = idx;
    scanned.visible.push(...declarationsOf(hide(path, line, st, off, reading), idx + 1));
    scanned.all.push(...declarationsOf(line, idx + 1).map((d) => d.key));
  });
  const open: string[] = [];
  if (st.block > 0) open.push(st.blockAt); // lenient: only THAT opener is dropped, real comments elsewhere stay comments
  if (st.triple !== null) open.push("triple");
  if (st.begin) open.push("begin");
  if (st.cond >= 0) open.push("cond");
  if (st.tpl) open.push("tpl");
  if (st.heredoc !== null) open.push("heredoc");
  return { scanned, open: open.filter((k) => !off.has(k)) };
}

/**
 * The declarations of `text`, visible and all, under one reading. Strict: a region that never closes hides the rest of the
 * file. Lenient: such a kind of region is not read at all (a stray `/*` in a regex, a lone quote in prose).
 */
export function scanDeclarations(path: string, text: string, reading: Reading): Scanned {
  const off = new Set<string>();
  for (let pass = 0; pass < 12; pass++) {
    const { scanned, open } = run(path, text, off, reading);
    if (reading === "strict" || open.length === 0) return scanned;
    for (const k of open) off.add(k);
  }
  return run(path, text, off, reading).scanned;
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

/** Marks that can change which declarations are visible: a declaration, or the start or end of a region or of the file. */
export const REGION_MARKER = /@"|\$@"|\br#*"|^\s*"#*\)?;?\s*$|\/\*|\*\/|\{-|-\}|\(\*|\*\)|--\[\[|\]\]|^=[a-z]|"""|'''|`|<<|^\s*#\s*(?:if|else|elif|endif)\b|^__(?:END|DATA)__|__halt_compiler|^(?:exit|die|return)\b|^\s*(?:if|while)\s+(?:False|0|None)\s*:|^\s*(?:async\s+)?def\s/i;
export const hasDeclaration = (line: string): boolean => {
  DECLARATION.lastIndex = 0;
  return DECLARATION.test(line);
};
