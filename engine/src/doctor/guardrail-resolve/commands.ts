// Reads a command line as text, never runs it (spec 7.3): which repo files does it execute? One linear pass, no regular
// expression over the whole text. The rule is turned around (lesson AO): a call of an interpreter or runner is understood
// only when its program is a literal file path. Everything else is `unknown` and is an error, so that the next shell form
// that nobody listed is not silent either.

const SEPARATORS = new Set([";", "\n", "|", "&", "(", ")"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "fi", "done", "time", "exec", "command", "nohup", "env", "sudo"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node", "python", "python2", "python3", "pypy", "pypy3", "ruby", "php", "perl", "lua", "Rscript", "source", ".", ...SHELLS]);
const SUBCOMMANDS = new Set(["run", "test", "exec", "x"]);
const LOAD_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader"]);
const CODE_FLAGS = new Set(["-c", "-e", "-E", "-p", "--eval", "--print", "-m", "-i", "-x"]);
const MANAGERS = new Set(["pnpm", "npm", "yarn", "bun"]);
const OTHER_PACKAGES = new Set(["-r", "--recursive", "--filter", "-F", "--workspace", "--workspaces", "-w"]);
const PM_DIR_FLAGS = new Set(["-C", "--dir", "--prefix", "--cwd"]);
/** Flags of other tools that make a command run in or read from another folder. Not understood: an error. */
const FOLDER_FLAGS = new Set(["-C", "--directory", "--prefix", "--dir", "--cwd", "--chdir", "--manifest-path", "--project", "--workdir"]);
const RUNNERS = new Set(["eval", "xargs"]);
const MAX_ARGV = 200;
const MAX_NEST = 5;
const MAX_COMMANDS = 20_000;

export type FileRef = { path: string; required: boolean };
/**
 * `unknown`: a place where the text does not say what runs (stdin, here-document, `-c`, `-m`, `eval`, a variable as command, a folder option
 * that is not understood): always an error. `chdirs`: literal folders of `cd` and `pushd`. `folder`: `make -C dir` or `npm --prefix dir`.
 */
export type CommandRefs = { files: FileRef[]; scripts: string[]; unknown: string[]; chdirs: string[]; folder?: { tool: "make" | "pm"; dir: string } };

const empty = (): CommandRefs => ({ files: [], scripts: [], unknown: [], chdirs: [] });
const isRedirect = (t: string): boolean => /^[0-9]*(?:<|>|&>)/.test(t);

function skipQuoted(text: string, from: number, q: string): number {
  let j = from + 1;
  while (j < text.length && text[j] !== q) j += q === '"' && text[j] === "\\" ? 2 : 1;
  return j;
}

/** The index of the `)` that closes the `$(` whose `(` is at `open`, or the end of the text. */
function closeParen(text: string, open: number): number {
  let depth = 0;
  for (let j = open; j < text.length; j++) {
    const c = text[j] as string;
    if (c === "'" || c === '"') j = skipQuoted(text, j, c);
    else if (c === "\\") j++;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j;
  }
  return text.length;
}

/**
 * Splits script text into simple commands (argument lists) at `;`, newline, `|`, `&`, parentheses outside quotes.
 * `$( ... )` and backticks are parsed as commands of their own, and leave `$(...)` in the word, so a word built by
 * a substitution is never read as a plain path. A here-document body is data: its first line says `<<`, which stays
 * in the command as a stdin marker. `#` starts a comment at the start of a word.
 */
export function commandsOf(text: string, nest = 0, out: string[][] = []): string[][] {
  let argv: string[] = [];
  let word = "";
  let has = false;
  let quote = "";
  const heredocs: string[] = [];
  const endWord = (): void => {
    if (has) argv.push(word);
    word = "";
    has = false;
  };
  const endCommand = (): void => {
    endWord();
    if (argv.length > 0 && out.length < MAX_COMMANDS) out.push(argv.slice(0, MAX_ARGV));
    argv = [];
  };
  const substitute = (i: number, close: number): void => {
    if (nest < MAX_NEST) commandsOf(text.slice(i + 1, close), nest + 1, out);
    word += "(...)";
    has = true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "$" && quote === '"' && text[i + 1] === "(") {
        const close = closeParen(text, i + 1);
        word += "$";
        substitute(i + 1, close);
        i = close;
      } else if (c === "`" && quote === '"') {
        const close = text.indexOf("`", i + 1);
        word += "$";
        substitute(i, close === -1 ? text.length : close);
        i = close === -1 ? text.length : close;
      } else if (c === "\\" && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < text.length) {
      if (text[i + 1] !== "\n") word += text[i + 1];
      has = true;
      i++;
    } else if (c === "#" && !has) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (c === "$" && text[i + 1] === "(") {
      const close = closeParen(text, i + 1);
      word += "$";
      substitute(i + 1, close);
      i = close;
    } else if (c === "`") {
      const close = text.indexOf("`", i + 1);
      word += "$";
      substitute(i, close === -1 ? text.length : close);
      i = close === -1 ? text.length : close;
    } else if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      endWord();
      argv.push("<<");
      let j = i + 2;
      if (text[j] === "-") j++;
      while (text[j] === " " || text[j] === "\t") j++;
      let delim = "";
      for (; j < text.length && !/[\s;|&()<>]/.test(text[j] as string); j++) if (text[j] !== "'" && text[j] !== '"' && text[j] !== "\\") delim += text[j];
      heredocs.push(delim);
      i = j - 1;
    } else if (SEPARATORS.has(c)) {
      endCommand();
      if (c === "\n" && heredocs.length > 0) i = skipHeredocs(text, i, heredocs);
    } else if (c === " " || c === "\t" || c === "\r") endWord();
    else {
      word += c;
      has = true;
    }
  }
  endCommand();
  return out;
}

/** After the newline at `i`: skips the body lines up to each delimiter line. Returns the index of the last newline consumed. */
function skipHeredocs(text: string, i: number, heredocs: string[]): number {
  let pos = i;
  for (const delim of heredocs.splice(0)) {
    for (;;) {
      const end = text.indexOf("\n", pos + 1);
      const line = text.slice(pos + 1, end === -1 ? text.length : end).trim();
      pos = end === -1 ? text.length : end;
      if (line === delim || end === -1) break;
    }
  }
  return pos;
}

const hasExpansion = (s: string): boolean => s.includes("$") || s.includes("`");
const clean = (p: string): string => (p.startsWith("./") ? p.slice(2) : p);
const looksLikePath = (s: string): boolean => s.includes("/") || s.startsWith(".");

/** The repo files, root scripts, undecided places and unfollowed parts of one command. `nest` limits `sh -c "sh -c ..."`. */
export function refsOfArgv(argv: readonly string[], nest = 0): CommandRefs {
  const r = empty();
  let i = 0;
  while (i < argv.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] as string) || KEYWORDS.has(argv[i] as string))) i++;
  const cmd = argv[i];
  if (cmd === undefined) return r;
  const name = cmd.slice(cmd.lastIndexOf("/") + 1);
  if (hasExpansion(cmd)) r.unknown.push(`the command "${cmd}" is a variable or a substitution`);
  else if (RUNNERS.has(name)) r.unknown.push(`${name} runs text that is built at run time`);
  else if (name === "find" && argv.some((t) => t === "-exec" || t === "-execdir" || t === "-ok" || t === "-okdir")) r.unknown.push("find -exec runs commands that are built at run time");
  else if (name === "cd" || name === "pushd") cdRefs(name, argv.slice(i + 1), r);
  else if (name === "popd" || name === "dirs") return r;
  else if (MANAGERS.has(name) || name === "npx") managerRefs(name, argv.slice(i + 1), nest, r);
  else if (name === "make" || name === "gmake") makeRefs(argv.slice(i + 1), r);
  else if (INTERPRETERS.has(name)) interpreterRefs(name, argv.slice(i + 1), r);
  else {
    if (looksLikePath(cmd)) r.files.push({ path: clean(cmd), required: true });
    folderFlags(name, argv.slice(i + 1), r);
  }
  return r;
}

function cdRefs(name: string, rest: readonly string[], r: CommandRefs): void {
  const target = rest.find((t) => !(t.startsWith("-") && t.length > 1 && t !== "-") && t !== "--") ?? rest[rest.length - 1];
  if (target === undefined || target === "-" || hasExpansion(target) || target.startsWith("~")) r.unknown.push(`${name} goes to a folder that is not a literal path`);
  else r.chdirs.push(clean(target));
}

function folderFlags(name: string, rest: readonly string[], r: CommandRefs): void {
  for (const t of rest) if (FOLDER_FLAGS.has(t.split("=")[0] as string)) r.unknown.push(`${name} ${t.split("=")[0]} runs in or reads from another folder, which is not understood`);
}

function managerRefs(name: string, rest: readonly string[], nest: number, r: CommandRefs): void {
  let k = 0;
  let dir: string | undefined;
  while (k < rest.length && (rest[k] as string).startsWith("-")) {
    const eq = (rest[k] as string).indexOf("=");
    const flag = eq === -1 ? (rest[k] as string) : (rest[k] as string).slice(0, eq);
    if (PM_DIR_FLAGS.has(flag)) {
      const v = eq === -1 ? rest[++k] : (rest[k] as string).slice(eq + 1);
      if (v === undefined || hasExpansion(v)) r.unknown.push(`${name} ${flag} names a folder that is not a literal path`);
      else dir = clean(v).replace(/\/+$/, "");
    } else if (OTHER_PACKAGES.has(flag)) r.unknown.push(`${name} ${flag} runs scripts of other packages, which are not understood`);
    k++;
  }
  if (dir !== undefined) r.folder = { tool: "pm", dir };
  const word = rest[k];
  if (word === undefined) return;
  if (name === "npx" || word === "exec" || word === "dlx" || word === "x") {
    const after = name === "npx" ? rest.slice(k) : rest.slice(k + 1);
    const inner = after[0] === "--" ? after.slice(1) : after;
    if (nest >= MAX_NEST) r.unknown.push("commands nested too deep");
    else merge(r, refsOfArgv(inner, nest + 1));
  } else if (word === "run" || word === "run-script") {
    const script = rest.slice(k + 1).find((t) => !t.startsWith("-"));
    if (script !== undefined) r.scripts.push(script);
  } else r.scripts.push(word);
}

function makeRefs(rest: readonly string[], r: CommandRefs): void {
  let dir: string | undefined;
  const files: string[] = [];
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k] as string;
    const eq = t.indexOf("=");
    const flag = t.startsWith("--") && eq !== -1 ? t.slice(0, eq) : t;
    const value = (): string | undefined => (t.startsWith("--") && eq !== -1 ? t.slice(eq + 1) : rest[++k]);
    if (flag === "-C" || flag === "--directory") {
      const v = value();
      if (v === undefined || hasExpansion(v)) r.unknown.push("make -C names a folder that is not a literal path");
      else dir = clean(v).replace(/\/+$/, "");
    } else if (flag === "-f" || flag === "--file" || flag === "--makefile") {
      const v = value();
      if (v === undefined || hasExpansion(v)) r.unknown.push("make -f names a file that is not a literal path");
      else files.push(clean(v));
    }
  }
  for (const f of files) r.files.push({ path: dir === undefined ? f : `${dir}/${f}`, required: true });
  if (dir !== undefined) r.folder = { tool: "make", dir };
}

const WHY = (name: string, what: string): string => `${name} ${what}`;

/** An interpreter is understood only when its program is a literal file path. */
function interpreterRefs(name: string, rest: readonly string[], r: CommandRefs): void {
  let stdin = false;
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k] as string;
    if (isRedirect(t)) {
      if (t.startsWith("<")) stdin = true;
      if (/^[0-9]*(?:<|>|>>|<<|&>)$/.test(t)) k++;
    } else if (t === "-" || t === "--stdin") r.unknown.push(WHY(name, "reads its program from stdin"));
    else if (CODE_FLAGS.has(t)) r.unknown.push(WHY(name, `${t} runs code or a module that is not a file path`));
    else if (LOAD_FLAGS.has(t)) {
      const v = rest[++k];
      if (v !== undefined && looksLikePath(v) && !hasExpansion(v)) r.files.push({ path: clean(v), required: true });
      else r.unknown.push(WHY(name, `${t} loads something that is not a literal file path`));
    } else if (t.startsWith("--require=") || t.startsWith("--import=") || t.startsWith("--loader=")) {
      const v = t.slice(t.indexOf("=") + 1);
      if (looksLikePath(v) && !hasExpansion(v)) r.files.push({ path: clean(v), required: true });
      else r.unknown.push(WHY(name, `${t.split("=")[0]} loads something that is not a literal file path`));
    } else if (t === "--") continue;
    else if (t.startsWith("-") || SUBCOMMANDS.has(t)) continue;
    else {
      if (hasExpansion(t)) r.unknown.push(WHY(name, `runs the program "${t}", which is a variable or a substitution`));
      else r.files.push({ path: clean(t), required: true });
      return;
    }
  }
  r.unknown.push(WHY(name, stdin ? "reads its program from stdin or a here-document" : "has no program file (it reads stdin or runs interactively)"));
}

function merge(into: CommandRefs, from: CommandRefs): void {
  into.files.push(...from.files);
  into.scripts.push(...from.scripts);
  into.chdirs.push(...from.chdirs);
  if (from.folder !== undefined) into.folder = from.folder;
  into.unknown.push(...from.unknown);
}

const SCRIPT_DIR_FORMS = [
  '$(dirname "$0")', "$(dirname $0)", '$(dirname "${BASH_SOURCE[0]}")', "$(dirname ${BASH_SOURCE[0]})", '$(dirname "$BASH_SOURCE")', "$(dirname $BASH_SOURCE)",
  "${0%/*}", "${BASH_SOURCE[0]%/*}", "${BASH_SOURCE%/*}",
];
const ROOT_FORMS = ["$(pwd)", "${PWD}", "$PWD"];

/** In a script that sits in `dir`, the forms that name its own folder and the working folder (the repo root) become plain paths. Any other variable stays and is a finding where it names a program. */
export function expandScriptDir(text: string, dir: string): string {
  let out = text;
  for (const f of SCRIPT_DIR_FORMS) out = out.split(f).join(dir === "" ? "." : dir);
  for (const f of ROOT_FORMS) out = out.split(f).join(".");
  return out;
}

const WORD_BREAK = new Set([" ", "\t", "\n", "\r", '"', "'", "`", "$", "(", ")", "{", "}", "[", "]", "<", ">", "|", "&", ";", "=", ",", ":", "@", "#", "!"]);

/** Every word of a script that can be a repo path, wherever it stands (in quotes, substitutions, here-documents). The net under the rules above. Bounded. */
export function wordsOf(text: string, max = 50_000): string[] {
  const out = new Set<string>();
  let word = "";
  const end = (): void => {
    if (word.length > 1 && (word.includes("/") || word.includes(".")) && out.size < max) out.add(word.startsWith("./") ? word.slice(2) : word);
    word = "";
  };
  for (const c of text) {
    if (WORD_BREAK.has(c)) end();
    else word += c;
  }
  end();
  return [...out];
}

const MAKE_FUNCTIONS = ["$(if", "$(call", "$(foreach", "$(strip", "$(filter", "$(or", "$(and", "$(shell"];

/** The command texts of a Makefile: the right side of each variable definition, and each recipe line. A recipe is read with the Makefile's own variables filled in; `$(MAKE)` is make; a line that starts with a make function is not a command (its parts are the definitions it uses). */
export function makefileCommands(text: string): string[] {
  const defs = new Map<string, string>();
  const lines = text.split("\n").slice(0, 20_000);
  const out: string[] = [];
  for (const line of lines) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*[:?+]?=\s*(.*)$/.exec(line);
    if (m !== null && !line.startsWith("\t")) {
      let rhs = (m[2] as string).trim();
      for (const [k, v] of defs) rhs = rhs.split(`$(${k})`).join(v).split(`\${${k}}`).join(v);
      if (!rhs.includes("$")) defs.set(m[1] as string, rhs);
      // A single word is a name (`PY := python3`), used later in a recipe; a longer value is a command.
      if (/\s/.test(rhs) || rhs.includes("/")) out.push(rhs);
    }
  }
  for (const raw of lines) {
    if (!raw.startsWith("\t")) continue;
    let line = raw.slice(1).replace(/^[@+-]+\s*/, "");
    if (MAKE_FUNCTIONS.some((f) => line.startsWith(f))) continue;
    line = line.split("$(MAKE)").join("make").split("${MAKE}").join("make");
    for (const [k, v] of defs) line = line.split(`$(${k})`).join(v).split(`\${${k}}`).join(v);
    out.push(line);
  }
  return out;
}
