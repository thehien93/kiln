// Reads a command line as text, never runs it (spec 7.3): which repo files does it execute? One linear pass, no regular
// expression over the whole text. What cannot be decided from the text is returned as `opaque`, never dropped.

const SEPARATORS = new Set([";", "\n", "|", "&", "(", ")", "`"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "fi", "done", "time", "exec", "command", "nohup", "env", "sudo"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node", "python", "python3", "ruby", "php", "perl", "source", ".", ...SHELLS]);
const SUBCOMMANDS = new Set(["run", "test", "exec", "x"]);
const LOAD_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader"]);
const MANAGERS = new Set(["pnpm", "npm", "yarn", "bun"]);
const OTHER_PACKAGES = new Set(["-r", "--recursive", "--filter", "-F", "--workspace", "--workspaces", "-w", "-C", "--dir", "--prefix", "--cwd"]);
const MAX_ARGV = 200;
const MAX_NEST = 3;

export type FileRef = { path: string; required: boolean };
/** `expansions`: a path position that holds a variable the text cannot resolve. */
export type CommandRefs = { files: FileRef[]; scripts: string[]; opaque: string[]; expansions: string[] };

/** Splits script text into simple commands (argv arrays) at `;`, newline, `|`, `&`, parentheses and backticks outside quotes. `#` starts a comment at the start of a word. */
export function commandsOf(text: string): string[][] {
  const out: string[][] = [];
  let argv: string[] = [];
  let word = "";
  let has = false;
  let quote = "";
  const endWord = (): void => {
    if (has) argv.push(word);
    word = "";
    has = false;
  };
  const endCommand = (): void => {
    endWord();
    if (argv.length > 0) out.push(argv.slice(0, MAX_ARGV));
    argv = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && i + 1 < text.length) word += text[++i];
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
    } else if (SEPARATORS.has(c)) {
      if (c === "`" || c === "(") word += c, has = true;
      else endCommand();
    } else if (c === " " || c === "\t" || c === "\r") endWord();
    else {
      word += c;
      has = true;
    }
  }
  endCommand();
  return out;
}

const hasExpansion = (s: string): boolean => s.includes("$") || s.includes("`");
const clean = (p: string): string => (p.startsWith("./") ? p.slice(2) : p);
const looksLikePath = (s: string): boolean => s.includes("/") || s.startsWith(".");

/** The repo files, root scripts and undecidable parts of one command. `nest` limits `sh -c "sh -c ..."`. */
export function refsOfArgv(argv: readonly string[], nest = 0): CommandRefs {
  const r: CommandRefs = { files: [], scripts: [], opaque: [], expansions: [] };
  let i = 0;
  while (i < argv.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] as string) || KEYWORDS.has(argv[i] as string))) i++;
  const cmd = argv[i];
  if (cmd === undefined) return r;
  if (hasExpansion(cmd)) return cmd.includes("/") ? { ...r, expansions: [`the path "${cmd}" is built by the shell`] } : { ...r, opaque: [`the command name "${cmd}" is built by the shell`] };
  const name = cmd.slice(cmd.lastIndexOf("/") + 1);
  if (name === "cd") return { ...r, opaque: ["cd changes the directory: the paths after it are not followed"] };
  if (MANAGERS.has(name) || name === "npx") return managerRefs(name, argv.slice(i + 1), nest, r);
  if (name === "make" || name === "gmake") return makeRefs(argv.slice(i + 1), r);
  if (INTERPRETERS.has(name)) return interpreterRefs(name, argv.slice(i + 1), nest, r);
  if (looksLikePath(cmd)) r.files.push({ path: clean(cmd), required: true });
  return r;
}

function managerRefs(name: string, rest: readonly string[], nest: number, r: CommandRefs): CommandRefs {
  let k = 0;
  while (k < rest.length && (rest[k] as string).startsWith("-")) {
    if (OTHER_PACKAGES.has((rest[k] as string).split("=")[0] as string)) r.opaque.push(`${name} ${rest[k]} runs scripts of other packages: not followed`);
    k++;
  }
  const word = rest[k];
  if (word === undefined) return r;
  if (name === "npx" || word === "exec" || word === "dlx" || word === "x") {
    const inner = name === "npx" ? rest.slice(k) : rest.slice(k + 1);
    return merge(r, nest < MAX_NEST ? refsOfArgv(inner, nest + 1) : { files: [], scripts: [], opaque: ["commands nested too deep"], expansions: [] });
  }
  if (word === "run" || word === "run-script") {
    const script = rest.slice(k + 1).find((t) => !t.startsWith("-"));
    if (script !== undefined) r.scripts.push(script);
    return r;
  }
  r.scripts.push(word);
  return r;
}

function makeRefs(rest: readonly string[], r: CommandRefs): CommandRefs {
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k] as string;
    if (t === "-f" || t === "--file" || t === "--makefile") {
      const v = rest[++k];
      if (v !== undefined) r.files.push({ path: clean(v), required: true });
    } else if (t.startsWith("--file=") || t.startsWith("--makefile=")) r.files.push({ path: clean(t.slice(t.indexOf("=") + 1)), required: true });
    else if (t === "-C" || t === "--directory") r.opaque.push("make -C runs in another directory: not followed");
  }
  return r;
}

function interpreterRefs(name: string, rest: readonly string[], nest: number, r: CommandRefs): CommandRefs {
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k] as string;
    if (SHELLS.has(name) && t === "-c") {
      const code = rest[k + 1];
      if (code === undefined || nest >= MAX_NEST) r.opaque.push("sh -c with no readable command");
      else for (const inner of commandsOf(code)) merge(r, refsOfArgv(inner, nest + 1));
      return r;
    }
    if (t === "-e" || t === "-p" || t === "--eval" || t === "--print" || t === "-E") {
      r.opaque.push(`${name} ${t} runs code given on the command line: not followed`);
      return r;
    }
    if (LOAD_FLAGS.has(t)) {
      const v = rest[++k];
      if (v !== undefined && looksLikePath(v)) r.files.push({ path: clean(v), required: true });
    } else if (t.startsWith("--require=") || t.startsWith("--import=") || t.startsWith("--loader=")) {
      const v = t.slice(t.indexOf("=") + 1);
      if (looksLikePath(v)) r.files.push({ path: clean(v), required: true });
    } else if (t.startsWith("-") || SUBCOMMANDS.has(t)) continue;
    else {
      if (hasExpansion(t)) r.expansions.push(`the script path "${t}" is built by the shell`);
      else r.files.push({ path: clean(t), required: true });
      return r;
    }
  }
  return r;
}

function merge(into: CommandRefs, from: CommandRefs): CommandRefs {
  into.files.push(...from.files);
  into.scripts.push(...from.scripts);
  into.opaque.push(...from.opaque);
  into.expansions.push(...from.expansions);
  return into;
}

const SCRIPT_DIR_FORMS = [
  '$(dirname "$0")', "$(dirname $0)", '$(dirname "${BASH_SOURCE[0]}")', "$(dirname ${BASH_SOURCE[0]})", '$(dirname "$BASH_SOURCE")', "$(dirname $BASH_SOURCE)",
  "${0%/*}", "${BASH_SOURCE[0]%/*}", "${BASH_SOURCE%/*}",
];
const ROOT_FORMS = ["$(pwd)", "${PWD}", "$PWD"];

/** In a script that sits in `dir`, the forms that name its own folder and the working folder (the repo root) become plain paths. Any other variable stays and is a finding where it names a file. */
export function expandScriptDir(text: string, dir: string): string {
  let out = text;
  for (const f of SCRIPT_DIR_FORMS) out = out.split(f).join(dir === "" ? "." : dir);
  for (const f of ROOT_FORMS) out = out.split(f).join(".");
  return out;
}
