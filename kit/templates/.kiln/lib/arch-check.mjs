// V2 architecture rules (spec 2): forbidden import edges declared in .kiln/arch-rules.json.
// Node built-ins only, no git, no network: it runs in a read-only `git archive` export. It reads source text and
// never runs it. Format and limits: kit/lint-scaffolds/README.md.

import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { familyOf, lexLines } from "./source-lex.mjs";

export const RULES_FILE = ".kiln/arch-rules.json";
export const MAX_RULES_BYTES = 65536;
export const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|php)$/i;
const DEFAULT_EXCLUDE = ["**/node_modules/**", "vendor/**", ".git/**"];
const RULE_KEYS = ["name", "from", "forbid", "message"];

/** `**` any text, `**\/` any directories (or none), `*` within one segment, `?` one character; a trailing `/**` also matches the directory. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${re.replace(/\\\/\.\*$/, "(?:\\/.*)?")}$`);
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
    return { name: r.name, message: r.message ?? "", from: globToRegExp(r.from), forbid: globToRegExp(r.forbid) };
  });
  return { rules, exclude: [...DEFAULT_EXCLUDE, ...exclude].map(globToRegExp) };
}

const Q = "([\"'`])([^\"'`\\n$]+)\\1"; // a quoted literal; a template literal with ${} is computed and not matched
const IMPORT_FROM = /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(["'])([^"'\n]+)\1/g;
const IMPORT_BARE = /\bimport\s*(["'])([^"'\n]+)\1/g;
const CALLS = [
  new RegExp(`\\b(?:require|import)\\s*(?:\\?\\.\\s*)?\\(\\s*${Q}\\s*[,)]`, "g"), // require("x"), require?.("x"), import("x", opts)
  new RegExp(`\\brequire\\s*\\.\\s*(?:call|apply)\\s*\\([^,()]*,\\s*\\[?\\s*${Q}`, "g"), // require.call(null, "x")
  new RegExp(`\\brequire\\s*\\.\\s*bind\\s*\\([^()]*\\)\\s*\\(\\s*${Q}`, "g"), // require.bind(null)("x")
  new RegExp(`(?:\\bcreateRequire\\s*\\([^()]*\\)|\\(\\s*\\d+\\s*,\\s*require\\s*\\)|\\bReflect\\s*\\.\\s*apply\\s*\\(\\s*require\\s*,[^,]*,\\s*\\[)\\s*\\(?\\s*${Q}`, "g"),
  new RegExp(`\\bimport\\s*\\.\\s*meta\\s*\\.\\s*resolve\\s*\\(\\s*${Q}`, "g"),
];
const PHP_USE = /^\s*use\s+(?:function\s+|const\s+)?([\w\\]+)(?:\s+as\s+\w+)?\s*;/gm;
// require or import read into a value: the import it makes cannot be seen, so a file that does it is unchecked
const INDIRECT = /(?:[=,(:]|\breturn)\s*(?:require|createRequire)\s*(?:[;,)\]}]|$)/m;

/**
 * Every import specifier of a source text, with its 1-based line. Comments are removed first (so a quote inside one
 * cannot end a match, and a commented-out import is not an import); strings are kept. An import whose name is computed
 * cannot be read and is not listed; `unreadable` is true when the text reads `require` into a value.
 */
export function importsOf(path, text) {
  const family = familyOf(path);
  const clean = family === undefined ? text : lexLines(text, family).map((l) => l.strings).join("\n");
  const out = [];
  const php = /\.php$/i.test(path);
  for (const re of php ? [PHP_USE] : [IMPORT_FROM, IMPORT_BARE, ...CALLS]) {
    for (const m of clean.matchAll(re)) {
      out.push({ specifier: php ? m[1] : m[2], line: clean.slice(0, m.index).split("\n").length });
    }
  }
  return out;
}

/** True when the file reads `require` or `createRequire` into a value, which hides the imports it makes. */
export function hasIndirectRequire(path, text) {
  if (/\.php$/i.test(path)) return false;
  const family = familyOf(path);
  const clean = family === undefined ? text : lexLines(text, family).map((l) => l.code).join("\n");
  return INDIRECT.test(clean);
}

/** The repo paths a relative specifier can mean, or the raw specifier for a package, alias or PHP namespace. */
function targetsOf(importer, specifier) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../") && specifier !== "." && specifier !== "..") return [specifier];
  const resolved = posix.normalize(posix.join(posix.dirname(importer), specifier));
  const noExt = resolved.replace(/\.[cm]?[jt]sx?$/i, "");
  return [...new Set([resolved, noExt, `${noExt}/index`])];
}

function* walk(root, dir, exclude) {
  for (const entry of readdirSync(posix.join(root, dir), { withFileTypes: true })) {
    const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isSymbolicLink()) continue; // a link is never followed
    if (entry.isDirectory()) {
      if (!exclude.some((re) => re.test(`${rel}/`) || re.test(rel))) yield* walk(root, rel, exclude);
    } else if (entry.isFile() && SOURCE_EXT.test(entry.name) && !exclude.some((re) => re.test(rel))) {
      yield rel;
    }
  }
}

/** Violations of `parsed` (from parseRules) in the tree at `root`. A file it cannot read is a violation: unchecked is not passed. */
export function checkArch(root, parsed) {
  const violations = [];
  let scanned = 0;
  for (const file of walk(root, "", parsed.exclude)) {
    const applicable = parsed.rules.filter((r) => r.from.test(file));
    if (applicable.length === 0) continue;
    scanned += 1;
    let text;
    try {
      if (lstatSync(posix.join(root, file)).size > MAX_SOURCE_BYTES) throw new Error("file too large to check");
      text = readFileSync(posix.join(root, file), "utf8");
    } catch (error) {
      violations.push({ rule: "(unchecked)", file, line: 0, specifier: "", message: error.message });
      continue;
    }
    if (hasIndirectRequire(file, text)) {
      violations.push({ rule: "(unchecked)", file, line: 0, specifier: "", message: "require is read into a value, so its imports cannot be checked" });
    }
    for (const { specifier, line } of importsOf(file, text)) {
      const targets = targetsOf(file, specifier);
      for (const rule of applicable) {
        if (targets.some((t) => rule.forbid.test(t))) violations.push({ rule: rule.name, file, line, specifier, message: rule.message });
      }
    }
  }
  return { violations, scanned };
}

export function formatViolation(v) {
  const why = v.message === "" ? "" : ` (${v.message})`;
  return `${v.file}:${v.line}: ${v.rule}: imports "${v.specifier}"${why}`;
}
