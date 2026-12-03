// Secret scan for the Kiln kit. No dependencies, no git, Node built-ins only.
//
// Usable three ways:
//   - as a module: scanText(text, { path, allow }) for any text, for example a diff before a push;
//   - as a tree walk without .git: scanTree(root, { allow, skip });
//   - as a CLI: node secret-scan.mjs [root]  (exit 1 when something is found).
//
// A finding never contains the secret. It has the rule, the path, the line and a fingerprint: the first
// 16 hex characters of the sha256 of the matched text. The allow list (.kiln/secret-allow.json, a
// guardrail file, never an inline comment in the scanned file) pins one fingerprint at one path pattern.
//
// Limits compared with gitleaks (https://github.com/gitleaks/gitleaks):
//   - about a dozen high-confidence token shapes instead of 150+ rules; a secret of another shape passes;
//   - no entropy detection, so a random password or a generic `api_key = "..."` passes;
//   - no history scan: it sees the files (or the text) it is given, not earlier commits;
//   - no decoding: base64, URL-encoded, archives and a token split over two string literals pass;
//   - plain text only: files with a NUL byte are skipped, and files over MAX_FILE_BYTES are skipped
//     (reported in `skipped`, not an error);
//   - no baseline file, no per-rule configuration, no commit-based allow;
//   - a private key is recognised by its header plus the start of its body, not by its length.
// It is a tripwire for the common accidents, not a replacement for gitleaks or GitHub push protection.

import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const ALLOW_FILE = ".kiln/secret-allow.json";

/** [rule, regexp]. Every pattern needs a distinctive prefix and a token-like length. */
const PATTERNS = [
  ["private-key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----[A-Za-z0-9+/=\s]{16,200}/g],
  ["aws-access-key-id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
  ["github-fine-grained-token", /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{20,}/g],
  ["anthropic-api-key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["openai-api-key", /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{40,}/g],
  ["google-api-key", /\bAIza[A-Za-z0-9_-]{35}\b/g],
  ["stripe-live-key", /\b[sr]k_live_[A-Za-z0-9]{24,}\b/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}/g],
];

export const RULES = PATTERNS.map(([rule]) => rule);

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
 * Parse the allow file. Each entry pins one secret: { rule, path (glob), fingerprint, reason }.
 * Anything else throws, so a typo in a guardrail file fails the scan instead of allowing everything.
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
    if (!RULES.includes(rule)) throw bad(`allow[${i}].rule must be one of ${RULES.join(", ")}`);
    if (typeof path !== "string" || path === "") throw bad(`allow[${i}].path must be a glob`);
    if (typeof fp !== "string" || !/^[0-9a-f]{16}$/.test(fp)) throw bad(`allow[${i}].fingerprint must be 16 hex characters`);
    if (typeof reason !== "string" || reason.trim() === "") throw bad(`allow[${i}].reason must say why`);
    return { rule, fingerprint: fp, pathRe: globToRegExp(path) };
  });
}

function isAllowed(finding, allow) {
  return allow.some((a) => a.rule === finding.rule && a.fingerprint === finding.fingerprint && a.pathRe.test(finding.path));
}

/**
 * Scan text. `path` only labels the findings (and is matched by the allow list). `allow` is the value
 * returned by parseAllow. Returns [{ rule, path, line, fingerprint }]; the matched text is never returned.
 */
export function scanText(text, options = {}) {
  const path = options.path ?? "<text>";
  const allow = options.allow ?? [];
  const findings = [];
  for (const [rule, pattern] of PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const line = text.slice(0, m.index).split("\n").length;
      const finding = { rule, path, line, fingerprint: fingerprint(m[0]) };
      if (!isAllowed(finding, allow)) findings.push(finding);
    }
  }
  return findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

function looksBinary(file) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

function* walk(root, dir, skipDirs) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    const rel = relative(root, full).split(sep).join("/");
    if (entry.isDirectory()) {
      if (entry.name !== ".git" && !skipDirs.has(rel)) yield* walk(root, full, skipDirs);
    } else if (entry.isFile()) yield { full, rel };
  }
}

/**
 * Scan every regular file under `root` without git. Symlinks are not followed. `skip` is a list of
 * directories relative to root (for example dependency_paths) that are not entered; .git never is.
 * Returns { findings, skipped: [{ path, reason }], scanned }.
 */
export function scanTree(root, options = {}) {
  const allow = options.allow ?? [];
  const skipDirs = new Set((options.skip ?? []).map((p) => p.replace(/\/+$/, "")));
  const findings = [];
  const skipped = [];
  let scanned = 0;
  for (const { full, rel } of walk(root, root, skipDirs)) {
    if (lstatSync(full).size > MAX_FILE_BYTES) skipped.push({ path: rel, reason: `larger than ${MAX_FILE_BYTES} bytes` });
    else if (looksBinary(full)) skipped.push({ path: rel, reason: "binary" });
    else {
      scanned += 1;
      findings.push(...scanText(readFileSync(full, "utf8"), { path: rel, allow }));
    }
  }
  return { findings, skipped, scanned };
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
  const { findings, skipped, scanned } = scanTree(root, { allow });
  for (const s of skipped) process.stdout.write(`skipped ${s.path} (${s.reason})\n`);
  for (const f of findings) process.stdout.write(`${formatFinding(f)}\n`);
  process.stdout.write(`secret-scan: ${scanned} files scanned, ${findings.length} findings, ${skipped.length} skipped\n`);
  return findings.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
