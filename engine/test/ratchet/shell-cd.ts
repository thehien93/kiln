/**
 * L140: finds a `cd` (or `pushd`, `popd`) in shell text that does not provably stop the script when it fails.
 * An allow-list over a small tokenizer: everything not on the list is flagged, and text it cannot parse is flagged.
 * Allowed: `cd x` then the OR operator and `exit` or `return` (also as the last command of a `{ ...; }` group);
 * the first command of a subshell, `( cd x && a && b )` or `$(cd x && a)`, whose other commands are all joined by `&&`;
 * a `cd` that is not itself tested, when the file turns errexit on (`set -e`, `set -o errexit`) as a real command at the
 * top level before it and never turns it off. The text after `-c` (`sh -c "cd x; run"`) is scanned as a script.
 * Still not seen: a `cd` that a variable or `eval` builds, a heredoc that is a script run later, `set -e` that a
 * function or a conditional switches on or off, errexit that a tested caller switches off, and an empty result of
 * `$(cd x && pwd)` that the script does not check. A `)` that closes a `case` pattern inside `$( ... )` confuses the
 * subshell match; the scan then flags rather than accepts.
 */
type Tok = { k: "w" | "op"; v: string; line: number };
type Mode = { m: "top" | "dq" | "sub"; extra: number };

const OPS = new Set(["\n", ";", ";;", "&&", "||", "|", "&", "(", "$(", ")"]);
const WORDS_BEFORE_CMD = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "time"]);
const TESTING = new Set(["if", "while", "until", "elif", "!"]);
const CDS = new Set(["cd", "pushd", "popd"]);

function stripHeredocs(text: string): string | number {
  const out: string[] = [];
  let term: string | null = null;
  const lines = text.split("\n");
  for (const line of lines) {
    if (term !== null) {
      if (line.trim() === term) term = null;
      out.push("");
      continue;
    }
    const m = /<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_]\w*))/.exec(line.replaceAll("<<<", "   "));
    if (m !== null) term = (m[1] ?? m[2] ?? m[3]) as string;
    out.push(line);
  }
  if (term !== null) return lines.length;
  return out.join("\n");
}

function tokenize(src: string): { toks: Tok[]; bad: number | null } {
  const toks: Tok[] = [];
  const modes: Mode[] = [{ m: "top", extra: 0 }];
  let word = "", inWord = false, wline = 1, line = 1, i = 0;
  const start = () => { if (!inWord) { inWord = true; wline = line; } };
  const flush = () => { if (inWord) toks.push({ k: "w", v: word, line: wline }); word = ""; inWord = false; };
  const op = (v: string) => { flush(); toks.push({ k: "op", v, line }); };
  const top = () => modes[modes.length - 1] as Mode;
  const bad = (): { toks: Tok[]; bad: number } => ({ toks, bad: line });
  while (i < src.length) {
    const c = src[i] as string, d = src[i + 1] ?? "";
    if (c === "`") return bad();
    if (top().m === "dq") {
      if (c === '"') { start(); modes.pop(); i++; continue; }
      if (c === "\\") { if (d === "\n") line++; else { start(); word += d; } i += 2; continue; }
      if (c === "$" && d === "(") { op("$("); modes.push({ m: "sub", extra: 0 }); i += 2; continue; }
      start(); word += c; if (c === "\n") line++; i++; continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end === -1) return bad();
      start(); word += src.slice(i + 1, end); line += src.slice(i, end).split("\n").length - 1; i = end + 1; continue;
    }
    if (c === '"') { start(); modes.push({ m: "dq", extra: 0 }); i++; continue; }
    if (c === "\\") { if (d === "\n") line++; else { start(); word += d; } i += 2; continue; }
    if (c === "#" && !inWord) { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { flush(); i++; continue; }
    if (c === "\n") { op("\n"); line++; i++; continue; }
    if (c === "$" && d === "(") { op("$("); if (top().m === "sub") top().extra++; i += 2; continue; }
    if (c === ";") { op(d === ";" ? ";;" : ";"); i += d === ";" ? 2 : 1; continue; }
    if (c === "&" && d !== ">" && !"<>".includes(src[i - 1] ?? "")) { op(d === "&" ? "&&" : "&"); i += d === "&" ? 2 : 1; continue; }
    if (c === "|") { op(d === "|" ? "||" : "|"); i += d === "|" ? 2 : 1; continue; }
    if (c === "(") { op("("); if (top().m === "sub") top().extra++; i++; continue; }
    if (c === ")") {
      op(")");
      if (top().m === "sub") { if (top().extra === 0) modes.pop(); else top().extra--; }
      i++; continue;
    }
    start(); word += c; i++;
  }
  flush();
  return modes.length === 1 ? { toks, bad: null } : { toks, bad: line };
}

const isOp = (t: Tok | undefined, ...v: string[]): boolean => t !== undefined && t.k === "op" && v.includes(t.v);
const isWord = (t: Tok | undefined, ...v: string[]): boolean => t !== undefined && t.k === "w" && v.includes(t.v);

function isCmdStart(toks: Tok[], i: number): boolean {
  const p = toks[i - 1];
  if (p === undefined || (p.k === "op" && OPS.has(p.v))) return true;
  if (p.k === "w" && WORDS_BEFORE_CMD.has(p.v)) return true;
  return isWord(p, "builtin", "command") && isCmdStart(toks, i - 1);
}

function segmentEnd(toks: Tok[], i: number): number {
  let j = i + 1, depth = 0;
  while (j < toks.length) {
    const t = toks[j] as Tok;
    if (depth === 0 && t.k === "op" && t.v !== "$(") break;
    if (t.k === "op") depth += t.v === ")" ? -1 : 1;
    j++;
  }
  return j;
}

function exitsGroup(toks: Tok[], j: number): boolean {
  const first = toks[j + 1];
  if (isWord(first, "exit", "return")) return true;
  if (!isWord(first, "{")) return false;
  const close = toks.findIndex((t, k) => k > j + 1 && isWord(t, "}"));
  if (close === -1) return false;
  let last = close - 1;
  while (last > j + 1 && isOp(toks[last], ";", "\n")) last--;
  let s = last;
  while (s > j + 1 && !isOp(toks[s - 1], ";", "\n") && !isWord(toks[s - 1], "{")) s--;
  return isWord(toks[s], "exit", "return");
}

function onlyAnds(toks: Tok[], j: number): boolean {
  if (!isOp(toks[j], "&&")) return false;
  let depth = 0;
  for (let k = j; k < toks.length; k++) {
    const t = toks[k] as Tok;
    if (t.k !== "op") continue;
    if (t.v === "(" || t.v === "$(") depth++;
    else if (t.v === ")") { if (depth === 0) return true; depth--; }
    else if (depth === 0 && (t.v === ";" || t.v === "\n" || t.v === "||" || t.v === "&" || t.v === ";;")) return false;
  }
  return false;
}

/** Index of the first `set` that turns errexit on at the top level, and whether any `set` turns it off. */
function errexit(toks: Tok[]): { on: number; off: boolean } {
  let on = Infinity, off = false, depth = 0;
  toks.forEach((t, i) => {
    if (t.k === "op") {
      if (t.v === "(" || t.v === "$(") depth++;
      else if (t.v === ")" && depth > 0) depth--;
      return;
    }
    if (t.v !== "set" || !isCmdStart(toks, i)) return;
    const args = toks.slice(i + 1, segmentEnd(toks, i)).map((a) => a.v);
    const real = i === 0 || isOp(toks[i - 1], "\n", ";");
    args.forEach((a, k) => {
      const named = args[k - 1] === "-o" || args[k - 1] === "+o";
      if (/^\+[a-zA-Z]*e/.test(a) || (args[k - 1] === "+o" && a === "errexit")) off = true;
      const sets = /^-[a-zA-Z]*e/.test(a) || (named && args[k - 1] === "-o" && a === "errexit");
      if (sets && real && depth === 0) on = Math.min(on, i);
    });
  });
  return { on, off };
}

function untested(toks: Tok[], p: number, j: number): boolean {
  return !(p > 0 && toks[p - 1]?.k === "w" && TESTING.has((toks[p - 1] as Tok).v)) && (j >= toks.length || isOp(toks[j], "\n", ";", ";;", ")"));
}

export function unguardedCds(text: string): number[] {
  const body = stripHeredocs(text);
  if (typeof body === "number") return [body];
  const { toks, bad } = tokenize(body);
  if (bad !== null) return [bad];
  const ee = errexit(toks);
  const hits = new Set<number>();
  toks.forEach((t, i) => {
    if (t.k === "w" && /^-[a-z]*c$/.test(toks[i - 1]?.v ?? "") && toks[i - 1]?.k === "w" && /\b(cd|pushd|popd)\b/.test(t.v) && unguardedCds(t.v).length > 0) hits.add(t.line);
    if (t.k !== "w" || !CDS.has(t.v) || !isCmdStart(toks, i)) return;
    const p = isWord(toks[i - 1], "builtin", "command") ? i - 1 : i;
    const j = segmentEnd(toks, i);
    const ok = (isOp(toks[j], "||") && exitsGroup(toks, j))
      || (isOp(toks[p - 1], "(", "$(") && onlyAnds(toks, j))
      || (ee.on < i && !ee.off && untested(toks, p, j));
    if (!ok) hits.add(t.line);
  });
  return [...hits].sort((a, b) => a - b);
}
