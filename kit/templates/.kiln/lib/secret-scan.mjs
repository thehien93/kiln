// Secret scan for the Kiln kit. No dependencies, no git, Node built-ins only.
//
// Usable three ways:
//   - as a module: scanText(text, { path, allow }) for any text;
//   - as a tree walk without .git: scanTree(root, { allow, skip });
//   - as a CLI: node secret-scan.mjs [root]  (exit 1 when something is found).
//
// Scanning a diff (the engine, before a push): there is no diff parser here. The caller extracts the
// added lines of ONE file and calls scanText(addedLines, { path: thatFile }). `line` is then relative to
// the text given (1 = its first line), not to the file, so the caller maps it back if it needs to.
//
// A finding never contains the secret. It has the rule, the path, the line and a fingerprint: the first
// 16 hex characters of the sha256 of the matched text. A path segment that itself matches a rule is
// replaced by [redacted:<rule>] in every output. The allow list (.kiln/secret-allow.json, a guardrail
// file, never an inline comment in the scanned file) pins one fingerprint at one path pattern.
//
// What is scanned: every regular file except the root .git and the `skip` directories (the project's
// dependency_paths). Text is read as UTF-8, UTF-16 with a BOM is decoded, and a file with a NUL byte is
// read as latin1 and checked with the prefix-based rules only. A file over MAX_FILE_BYTES is not read: it
// is reported as rule "file-too-large" (fingerprint = hash of its content) so it fails unless allowed.
//
// Limits compared with gitleaks (https://github.com/gitleaks/gitleaks):
//   - 18 high-confidence rules instead of 150+; a secret of another shape passes;
//   - no entropy detection, so a random password, a generic `api_key = "..."` and an AWS secret access
//     key (40 random characters, no prefix) pass unless they sit in a URL with a password;
//   - no history scan: it sees the files (or the text) it is given, not earlier commits;
//   - no decoding: base64, URL-encoded, archives, UTF-16 without a BOM and a token split over two
//     string literals pass; symlinks are not followed;
//   - no baseline file, no per-rule configuration, no commit-based allow;
//   - a URL password is only flagged when it is not an obvious placeholder (password, changeme, ...), and a
//     token whose body is one repeated character (sk_test_xxxx...) is treated as a placeholder;
//   - every rule is linear in the input (no nested quantifiers; the private key is read by a small scanner,
//     not a regex), because the engine scans hostile diffs in-process.
// It is a tripwire for the common accidents, not a replacement for gitleaks or GitHub push protection.

import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const ALLOW_FILE = ".kiln/secret-allow.json";
export const FILE_RULE = "file-too-large";

const L = "(?<![A-Za-z0-9])"; // a token may follow `_` or `-`, not a letter or digit
const R = "(?![A-Za-z0-9])";

const PEM_HEADER = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const BASE64 = /[A-Za-z0-9+/]/;

/** Index after the blanks, escaped newlines, comment marks and `Name: value` lines that may follow a PEM header. */
function skipPemSeparators(text, from) {
  let i = from;
  for (;;) {
    const c = text[i];
    if (c === " " || c === "\n" || c === "\r" || c === "\t" || c === "#" || c === "*" || c === ";" || c === ">") i += 1;
    else if (c === "/" && text[i + 1] === "/") i += 2;
    else if (c === "\\" && (text[i + 1] === "n" || text[i + 1] === "r" || text[i + 1] === "t")) i += 2;
    else {
      let j = i;
      while (j < text.length && /[A-Za-z-]/.test(text[j])) j += 1;
      if (j === i || text[j] !== ":" || (text[j + 1] !== " " && text[j + 1] !== "\t")) return i;
      let k = j + 2;
      while (k < j + 102 && k < text.length && text[k] !== "\n" && text[k] !== "\\") k += 1;
      i = k;
    }
  }
}

/**
 * A private key is a PEM header followed, past blanks, escaped newlines (\n in JSON), comment marks and
 * legacy `Proc-Type: ...` lines, by at least 16 base64 characters. Read with a scanner, not a regex: every
 * step advances, so no input can make it backtrack.
 */
function* findPrivateKeys(text) {
  for (const h of text.matchAll(PEM_HEADER)) {
    const start = skipPemSeparators(text, h.index + h[0].length);
    let end = start;
    while (end < text.length && end - start < 200 && BASE64.test(text[end])) end += 1;
    if (end - start >= 16) yield { index: h.index, text: text.slice(h.index, end), groups: [] };
  }
}

const PLACEHOLDER_PASSWORDS = new Set([
  "password", "passwd", "secret", "changeme", "change-me", "example", "test", "testing", "postgres", "mysql", "admin",
  "redacted", "placeholder", "password123", "yourpassword", "mypassword", "x-oauth-basic",
]);

function urlPasswordAccepted(m) {
  const [, user, pw] = m;
  const lower = pw.toLowerCase();
  if (/^[$%{<\[(*]/.test(pw) || /^[x*.\-_#]+$/i.test(pw)) return false;
  if (PLACEHOLDER_PASSWORDS.has(lower) || lower === user.toLowerCase()) return false;
  return !/^(your|my|example|replace|redacted|placeholder|changeme)/.test(lower);
}

/** Token whose variable part is one repeated character (sk_test_xxxx, ghp_0000): a placeholder, not a secret. */
function tokenAccepted(m) {
  const body = m.slice(1).join("").replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  return new Set(body).size > 1;
}

/**
 * prefix: the rule needs a distinctive prefix, so it is also applied to binary files read as latin1.
 * Token rules capture their variable part in group 1 (and 2) for tokenAccepted. All quantifiers are
 * single and unnested (or bounded), so matching is linear.
 */
const PATTERNS = [
  { rule: "private-key", prefix: true, find: findPrivateKeys },
  { rule: "aws-access-key-id", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}(?:AKIA|ASIA)([0-9A-Z]{16})${R}`, "g") },
  { rule: "github-token", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}gh[pousr]_([A-Za-z0-9]{36,})`, "g") },
  // `ghs_<app id>_<JWT>`, about 520 characters, since October 2026. The lookahead leaves the old format to the rule above, so its
  // fingerprints in an allow list stay valid and nothing is reported twice.
  { rule: "github-app-token", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}ghs_(?![A-Za-z0-9]{36})([A-Za-z0-9._-]{36,})`, "g") },
  { rule: "github-fine-grained-token", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}github_pat_([A-Za-z0-9_]{50,})`, "g") },
  { rule: "slack-token", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}xox[abeoprs]-([A-Za-z0-9-]{20,})`, "g") },
  { rule: "slack-app-token", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}xapp-[0-9]-([A-Za-z0-9-]{30,})`, "g") },
  { rule: "slack-webhook-url", prefix: true, re: /https:\/\/hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9\/]{20,}/g },
  { rule: "anthropic-api-key", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}sk-ant-([A-Za-z0-9_-]{20,})`, "g") },
  { rule: "openai-api-key", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}sk-(?!ant-)(?:proj-|svcacct-|admin-)?([A-Za-z0-9_-]{40,})`, "g") },
  { rule: "google-api-key", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}AIza([A-Za-z0-9_-]{35})${R}`, "g") },
  { rule: "stripe-key", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}[sr]k_(?:live|test)_([A-Za-z0-9]{24,})`, "g") },
  { rule: "stripe-webhook-secret", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}whsec_([A-Za-z0-9]{24,})`, "g") },
  { rule: "sendgrid-api-key", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}SG\\.([A-Za-z0-9_-]{22})\\.([A-Za-z0-9_-]{43})`, "g") },
  { rule: "npm-token", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}npm_([A-Za-z0-9]{36})${R}`, "g") },
  { rule: "gitlab-token", prefix: true, accept: tokenAccepted, re: new RegExp(`${L}glpat-([A-Za-z0-9_-]{20,})`, "g") },
  { rule: "jwt", prefix: true, re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { rule: "url-password", prefix: false, accept: urlPasswordAccepted, re: /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/([^\s:\/@'"<>]{1,64}):([^\s\/@'"<>]{6,128})@[^\s\/'"<>@]{1,100}/g },
];

/** Accepted matches of one rule as { index, text }. */
function* matchesOf({ re, find, accept }, text) {
  if (find !== undefined) {
    yield* find(text);
    return;
  }
  for (const m of text.matchAll(re)) if (accept === undefined || accept(m)) yield { index: m.index, text: m[0] };
}

export const RULES = PATTERNS.map((p) => p.rule);

export function fingerprint(match) {
  return createHash("sha256").update(match).digest("hex").slice(0, 16);
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * Parse the allow file. Each entry pins one secret (or one oversized file, rule "file-too-large"):
 * { rule, path (glob), fingerprint, reason }. Anything else throws, so a typo in a guardrail file fails
 * the scan instead of allowing everything.
 */
export function parseAllow(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${ALLOW_FILE} is not valid JSON: ${error.message}`);
  }
  const bad = (m) => new Error(`${ALLOW_FILE}: ${m}`);
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw bad("must be an object");
  const extra = Object.keys(data).filter((k) => k !== "allow");
  if (extra.length > 0 || !Array.isArray(data.allow)) throw bad('must be exactly { "allow": [ ... ] }');
  return data.allow.map((entry, i) => {
    if (typeof entry !== "object" || entry === null) throw bad(`allow[${i}] must be an object`);
    for (const k of Object.keys(entry)) {
      if (!["rule", "path", "fingerprint", "reason"].includes(k)) throw bad(`allow[${i}] has unknown key "${k}"`);
    }
    const { rule, path, fingerprint: fp, reason } = entry;
    if (!RULES.includes(rule) && rule !== FILE_RULE) throw bad(`allow[${i}].rule must be one of ${[...RULES, FILE_RULE].join(", ")}`);
    if (typeof path !== "string" || path === "") throw bad(`allow[${i}].path must be a glob`);
    if (typeof fp !== "string" || !/^[0-9a-f]{16}$/.test(fp)) throw bad(`allow[${i}].fingerprint must be 16 hex characters`);
    if (typeof reason !== "string" || reason.trim() === "") throw bad(`allow[${i}].reason must say why`);
    return { rule, fingerprint: fp, pathRe: globToRegExp(path) };
  });
}

function isAllowed(rule, fp, path, allow) {
  return allow.some((a) => a.rule === rule && a.fingerprint === fp && a.pathRe.test(path));
}

/** Replace every part of `path` that matches a rule with [redacted:<rule>]. */
export function redactPath(path) {
  const spans = [];
  for (const pattern of PATTERNS) {
    for (const m of matchesOf(pattern, path)) spans.push({ start: m.index, end: m.index + m.text.length, rule: pattern.rule });
  }
  spans.sort((x, y) => x.start - y.start);
  let out = "";
  let at = 0;
  for (const span of spans) {
    if (span.start < at) continue;
    out += `${path.slice(at, span.start)}[redacted:${span.rule}]`;
    at = span.end;
  }
  return out + path.slice(at);
}

function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineOf(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function scan(text, path, allow, prefixOnly) {
  const findings = [];
  let starts;
  const label = redactPath(path);
  for (const pattern of PATTERNS) {
    if (prefixOnly && !pattern.prefix) continue;
    const { rule } = pattern;
    for (const m of matchesOf(pattern, text)) {
      const fp = fingerprint(m.text);
      if (isAllowed(rule, fp, path, allow)) continue;
      starts ??= lineStarts(text);
      findings.push({ rule, path: label, line: lineOf(starts, m.index), fingerprint: fp });
    }
  }
  return findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

/**
 * Scan text. `path` only labels the findings (and is matched by the allow list); `line` is relative to
 * `text`. `allow` is the value returned by parseAllow. Returns [{ rule, path, line, fingerprint }]; the
 * matched text is never returned.
 */
export function scanText(text, options = {}) {
  return scan(text, options.path ?? "<text>", options.allow ?? [], false);
}

function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: buf.subarray(2).toString("utf16le"), prefixOnly: false };
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const even = buf.subarray(2, 2 + ((buf.length - 2) & ~1));
    return { text: Buffer.from(even).swap16().toString("utf16le"), prefixOnly: false };
  }
  if (buf.subarray(0, 8192).includes(0)) return { text: buf.toString("latin1"), prefixOnly: true };
  return { text: buf.toString("utf8"), prefixOnly: false };
}

function hashFile(file) {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex").slice(0, 16);
}

function* walk(root, dir, skipDirs) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    const rel = relative(root, full).split(sep).join("/");
    if (entry.isDirectory()) {
      if (rel !== ".git" && !skipDirs.has(rel)) yield* walk(root, full, skipDirs);
    } else if (entry.isFile()) yield { full, rel };
  }
}

/**
 * Scan every regular file under `root` without git. Symlinks are not followed. `skip` is a list of
 * directories relative to root (the project's dependency_paths) that are not entered; only the root .git
 * is skipped besides them. Returns { findings, scanned }.
 */
export function scanTree(root, options = {}) {
  const allow = options.allow ?? [];
  const skipDirs = new Set((options.skip ?? []).map((p) => p.replace(/\/+$/, "")));
  const findings = [];
  let scanned = 0;
  for (const { full, rel } of walk(root, root, skipDirs)) {
    scanned += 1;
    if (lstatSync(full).size > MAX_FILE_BYTES) {
      const fp = hashFile(full);
      if (!isAllowed(FILE_RULE, fp, rel, allow)) findings.push({ rule: FILE_RULE, path: redactPath(rel), line: 0, fingerprint: fp });
      continue;
    }
    const { text, prefixOnly } = decode(readFileSync(full));
    findings.push(...scan(text, rel, allow, prefixOnly));
  }
  return { findings, scanned };
}

export function formatFinding(f) {
  return `${f.path}:${f.line} ${f.rule} fingerprint=${f.fingerprint}`;
}

function main(argv) {
  const root = argv[0] ?? ".";
  let allow = [];
  try {
    allow = parseAllow(readFileSync(join(root, ALLOW_FILE), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      process.stderr.write(`secret-scan: ${error.message}\n`);
      return 2;
    }
  }
  const { findings, scanned } = scanTree(root, { allow });
  for (const f of findings) process.stdout.write(`${formatFinding(f)}\n`);
  process.stdout.write(`secret-scan: ${scanned} files scanned, ${findings.length} findings\n`);
  return findings.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
