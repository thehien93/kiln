// docs-lint for the Kiln kit (spec 2.1). Node built-ins only, no git.
//
// Checks:
//   broken-link      a relative link in AGENTS.md, ARCHITECTURE.md, README.md or docs/**/*.md whose target
//                    does not exist (anchors are not checked; http(s), mailto and absolute links are ignored)
//   not-in-index     a file under docs/ that docs/index.md does not link to
//   agents-too-long  AGENTS.md has more than MAX_AGENTS_LINES lines
// A missing AGENTS.md or docs/index.md is reported too (missing-file), and so is an AGENTS.md that is not a
// regular file (not-regular-file). Links inside HTML comments are ignored; a link target may contain spaces.

import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_AGENTS_LINES = 100;
const ROOT_DOCS = ["AGENTS.md", "ARCHITECTURE.md", "README.md"];

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** Targets of inline links, images and reference definitions, outside code. */
export function extractLinks(markdown) {
  const links = [];
  let fenced = false;
  // A link inside an HTML comment is invisible to a reader: it neither counts nor can be broken.
  const visible = markdown.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " "));
  for (const raw of visible.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const line = raw.replace(/`[^`]*`/g, "");
    // A target may contain spaces (checked as written); a trailing "title" is not part of it.
    for (const m of line.matchAll(/\]\(\s*(?:<([^>]*)>|([^)]*?))(?:\s+["'][^)]*)?\s*\)/g)) {
      if ((m[1] ?? m[2]) !== "") links.push(m[1] ?? m[2]);
    }
    const def = /^\s{0,3}\[[^\]]+\]:\s*(?:<([^>]*)>|(\S+))/.exec(line);
    if (def) links.push(def[1] ?? def[2]);
  }
  return links;
}

/** The file a relative link points at (relative to `fromDir`), or null when it is not a file link. */
function localTarget(link, fromDir) {
  if (link === "" || link.startsWith("#") || link.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(link)) return null;
  const clean = link.split("#")[0].split("?")[0];
  if (clean === "") return null;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // keep the raw text: it will most likely not exist and be reported
  }
  return resolve(fromDir, decoded);
}

function lintLinks(root, file, problems) {
  const rel = relative(root, file).split(sep).join("/");
  for (const link of extractLinks(readFileSync(file, "utf8"))) {
    const target = localTarget(link, dirname(file));
    if (target !== null && !existsSync(target)) problems.push({ rule: "broken-link", path: rel, message: `link to ${link} does not exist` });
  }
}

function lintIndex(root, docsFiles, problems) {
  const indexPath = join(root, "docs", "index.md");
  if (!existsSync(indexPath)) {
    problems.push({ rule: "missing-file", path: "docs/index.md", message: "docs/index.md is missing" });
    return;
  }
  const linked = new Set();
  for (const link of extractLinks(readFileSync(indexPath, "utf8"))) {
    const target = localTarget(link, dirname(indexPath));
    if (target !== null) linked.add(target);
  }
  for (const file of docsFiles) {
    if (file !== indexPath && !linked.has(file)) {
      const rel = relative(root, file).split(sep).join("/");
      problems.push({ rule: "not-in-index", path: rel, message: "is not linked from docs/index.md" });
    }
  }
}

function lintAgents(root, problems) {
  const file = join(root, "AGENTS.md");
  if (!existsSync(file)) {
    problems.push({ rule: "missing-file", path: "AGENTS.md", message: "AGENTS.md is missing" });
    return;
  }
  if (!lstatSync(file).isFile()) {
    problems.push({ rule: "not-regular-file", path: "AGENTS.md", message: "AGENTS.md must be a regular file, not a symlink or directory" });
    return;
  }
  const lines = readFileSync(file, "utf8").replace(/\n$/, "").split("\n").length;
  if (lines > MAX_AGENTS_LINES) {
    problems.push({ rule: "agents-too-long", path: "AGENTS.md", message: `has ${lines} lines, the limit is ${MAX_AGENTS_LINES}` });
  }
}

/** Returns [{ rule, path, message }]; an empty list means the docs are clean. Symlinked files are ignored. */
export function lintDocs(root) {
  const problems = [];
  const docsFiles = listFiles(join(root, "docs")).filter((f) => !lstatSync(f).isSymbolicLink());
  lintAgents(root, problems);
  lintIndex(root, docsFiles, problems);
  const markdown = [
    ...ROOT_DOCS.map((n) => join(root, n)).filter((f) => existsSync(f)),
    ...docsFiles.filter((f) => f.endsWith(".md")),
  ];
  for (const file of markdown) lintLinks(root, file, problems);
  return problems;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = lintDocs(process.argv[2] ?? ".");
  for (const p of problems) process.stdout.write(`${p.path}: ${p.rule}: ${p.message}\n`);
  process.stdout.write(`docs-lint: ${problems.length} problems\n`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
