// V2 architecture rules (spec 2): forbidden import edges declared in .kiln/arch-rules.json.
// Node built-ins only, no git, no network: it runs in a read-only `git archive` export. It reads source text and
// never runs it. Format and limits: kit/lint-scaffolds/README.md.

import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { analyzeSource } from "./arch-imports.mjs";

export const RULES_FILE = ".kiln/arch-rules.json";
export const MAX_RULES_BYTES = 65536;
export const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const SCRIPT_EXT = /\.(?:[cm]?[jt]sx?|php)$/i;
// Files that cannot import code. Everything else that a rule's `from` matches and that is not a script is unchecked (L23).
const INERT_EXT = /\.(?:md|txt|json|ya?ml|css|scss|less|svg|png|jpe?g|gif|ico|webp|woff2?|ttf|eot|map|lock|snap|csv|pdf)$/i;
const DEFAULT_EXCLUDE = ["**/node_modules/**", "vendor/**", ".git/**"];
const RULE_KEYS = ["name", "from", "forbid", "message"];

/**
 * `**` any text, `**\/` any directories (or none), `*` within one segment, `?` one character; a trailing `/**` also matches the
 * directory. Every construct matches every character, a line terminator too, except that `*` and `?` never match "/" (L65:
 * `.` does not match LF, CR, U+2028 or U+2029). There are no character classes: `[` is a literal.
 */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:[^]*/)?";
        i += 2;
      } else {
        re += "[^]*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${re.replace(/\\\/\[\^\]\*$/, "(?:\\/[^]*)?")}$`);
}

/** Parse and validate the rules file text. Throws an Error that names the problem. */
export function parseRules(text) {
  if (text.length > MAX_RULES_BYTES) throw new Error(`${RULES_FILE} is too large`);
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${RULES_FILE} is not valid JSON: ${error.message}`);
  }
  const bad = (m) => new Error(`${RULES_FILE}: ${m}`);
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw bad("must be an object");
  for (const k of Object.keys(data)) if (!["version", "rules", "exclude"].includes(k)) throw bad(`unknown key "${k}"`);
  if (data.version !== 1) throw bad("version must be 1");
  if (!Array.isArray(data.rules) || data.rules.length === 0) throw bad("rules must be a non-empty list");
  const exclude = data.exclude ?? [];
  if (!Array.isArray(exclude) || !exclude.every((g) => typeof g === "string" && g !== "")) throw bad("exclude must be a list of globs");
  const names = new Set();
  const rules = data.rules.map((r, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) throw bad(`rules[${i}] must be an object`);
    for (const k of Object.keys(r)) if (!RULE_KEYS.includes(k)) throw bad(`rules[${i}]: unknown key "${k}"`);
    for (const k of ["name", "from", "forbid"]) {
      if (typeof r[k] !== "string" || r[k] === "") throw bad(`rules[${i}].${k} must be a non-empty string`);
    }
    if (r.message !== undefined && typeof r.message !== "string") throw bad(`rules[${i}].message must be a string`);
    if (r.from.startsWith("/") || r.from.includes("..")) throw bad(`rules[${i}].from must be a path glob inside the repo`);
    if (names.has(r.name)) throw bad(`duplicate rule name "${r.name}"`);
    names.add(r.name);
    return { name: r.name, message: r.message ?? "", from: globToRegExp(r.from), forbid: globToRegExp(r.forbid), forbidPhp: new RegExp(globToRegExp(r.forbid).source, "i") };
  });
  return { rules, exclude: [...DEFAULT_EXCLUDE, ...exclude].map(globToRegExp) };
}

/** Edges and unchecked reasons of one file (arch-imports.mjs). Kept as `importsOf` for callers that need only the edges. */
export function importsOf(path, text) {
  return analyzeSource(path, text).edges;
}

/** The repo paths a relative specifier can mean, or the raw specifier for a package, alias or PHP namespace. A backslash counts as a slash. */
function targetsOf(importer, specifier) {
  const slashed = specifier.replace(/\\/g, "/");
  const relative = slashed.startsWith("./") || slashed.startsWith("../") || slashed === "." || slashed === "..";
  if (!relative) return [specifier];
  const resolved = posix.normalize(posix.join(posix.dirname(importer), slashed));
  const noExt = resolved.replace(/\.[cm]?[jt]sx?$/i, "");
  return [...new Set([resolved, noExt, `${noExt}/index`])];
}

/** Every file and symlink under `dir` that is not excluded. A symlink is reported, never followed. */
function* walk(root, dir, exclude) {
  for (const entry of readdirSync(posix.join(root, dir), { withFileTypes: true })) {
    const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isSymbolicLink()) yield { rel, kind: "symlink" };
    else if (entry.isDirectory()) {
      if (!exclude.some((re) => re.test(`${rel}/`) || re.test(rel))) yield* walk(root, rel, exclude);
    } else if (!exclude.some((re) => re.test(rel))) yield { rel, kind: entry.isFile() ? "file" : "special" };
  }
}

const unchecked = (file, message) => ({ rule: "(unchecked)", file, line: 0, specifier: "", message });

function checkFile(root, file, applicable) {
  let text;
  try {
    if (lstatSync(posix.join(root, file)).size > MAX_SOURCE_BYTES) throw new Error("file too large to check");
    text = readFileSync(posix.join(root, file), "utf8");
  } catch (error) {
    return [unchecked(file, error.message)];
  }
  const { edges, unchecked: reasons } = analyzeSource(file, text);
  const php = /\.php$/i.test(file); // PHP class and namespace names are case-insensitive, so a forbid glob matches them without case
  const out = reasons.map((r) => unchecked(file, r));
  for (const { specifier, line } of edges) {
    const targets = php ? targetsOf(file, specifier).flatMap((t) => [t, `\\${t}`]) : targetsOf(file, specifier); // PHP: `\App\Db` and `App\Db` are one name, so a forbid glob may spell either
    for (const rule of applicable) {
      if (targets.some((t) => (php ? rule.forbidPhp : rule.forbid).test(t))) out.push({ rule: rule.name, file, line, specifier, message: rule.message });
    }
  }
  return out;
}

/**
 * Violations of `parsed` (from parseRules) in the tree at `root`. This is a gate and it fails closed:
 * - every symlink or special file outside the excludes is a violation named "(unchecked)", whatever its path, because
 *   a link can bring a directory that a rule covers under another name;
 * - a file of a kind it cannot read (any extension that is neither a script nor a known inert type) under a rule's
 *   `from`, and a file it cannot parse, are each "(unchecked)";
 * - a rule whose `from` matches no file at all is "(no-files)": a rule that checks nothing is a typo or a moved
 *   directory, and a person must see that instead of a pass.
 */
export function checkArch(root, parsed) {
  const violations = [];
  const matched = new Set();
  let scanned = 0;
  for (const { rel: file, kind } of walk(root, "", parsed.exclude)) {
    const applicable = parsed.rules.filter((r) => r.from.test(file) || (kind === "symlink" && r.from.test(`${file}/x`)));
    for (const r of applicable) matched.add(r.name);
    if (kind !== "file") violations.push(unchecked(file, `a ${kind} is never followed, so what it points at is not checked`));
    else if (applicable.length === 0) continue;
    else if (SCRIPT_EXT.test(file)) {
      scanned += 1;
      violations.push(...checkFile(root, file, applicable));
    } else if (!INERT_EXT.test(file)) violations.push(unchecked(file, "a file type the check cannot read (add it to exclude if it cannot import code)"));
  }
  for (const r of parsed.rules) {
    if (!matched.has(r.name)) violations.push({ rule: "(no-files)", file: r.name, line: 0, specifier: "", message: `rule "${r.name}": its "from" glob matches no file, so it checks nothing (fix the glob or remove the rule)` });
  }
  return { violations, scanned };
}

/** A name from a file or a specifier on one line, with control characters, line separators and bidi marks written as \uXXXX (L67). */
export function oneLine(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function formatViolation(v) {
  const why = v.message === "" ? "" : ` (${oneLine(v.message)})`;
  if (v.rule === "(no-files)") return oneLine(v.message);
  const file = oneLine(v.file);
  return v.rule === "(unchecked)" ? `${file}: unchecked${why}` : `${file}:${v.line}: ${oneLine(v.rule)}: imports "${oneLine(v.specifier)}"${why}`;
}
