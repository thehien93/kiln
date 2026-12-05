// V1 built-in checks that are about the project's files, not about code: makefile shadowing and
// placeholders left over from the template. Node built-ins only, read-only.

import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// GNU make reads GNUmakefile, then makefile, then Makefile, so a PR that adds one of the first two
// replaces every target. The kit always runs `make -f Makefile`; these files are rejected as well.
const SHADOWS = ["GNUmakefile", "makefile"];

function sameFile(a, b) {
  const x = lstatSync(a);
  const y = lstatSync(b);
  return x.ino === y.ino && x.dev === y.dev;
}

/** Problems for a GNUmakefile or makefile that is a different file from Makefile. */
export function findMakefileShadows(root) {
  const real = readdirSync(root);
  const makefile = join(root, "Makefile");
  const problems = [];
  for (const name of SHADOWS) {
    // Compare real directory entries: on a case-insensitive file system `makefile` may be Makefile itself.
    if (!real.includes(name) || !existsSync(join(root, name))) continue;
    if (existsSync(makefile) && sameFile(join(root, name), makefile)) continue;
    problems.push(`${name} takes precedence over Makefile in GNU make: remove it`);
  }
  return problems;
}

// REPLACE-... marks a value to fill in. `replace-me` is the lowercase form for values that must match a
// lowercase pattern, such as the project id.
const PLACEHOLDER = /REPLACE-[A-Za-z0-9]|(?<![a-z0-9-])replace-me(?![a-z0-9-])/;

function placeholderFiles(root) {
  const files = [".kiln/project.yaml", "AGENTS.md", "ARCHITECTURE.md"];
  const runbooks = join(root, "docs", "runbooks");
  if (existsSync(runbooks)) {
    for (const name of readdirSync(runbooks).sort()) if (name.endsWith(".md")) files.push(`docs/runbooks/${name}`);
  }
  return files;
}

/** [{ path, line }] for every REPLACE-... marker still in the files a project must fill in. */
export function findPlaceholders(root) {
  const found = [];
  for (const path of placeholderFiles(root)) {
    const file = join(root, path);
    if (!existsSync(file)) continue;
    readFileSync(file, "utf8").split("\n").forEach((text, i) => {
      if (PLACEHOLDER.test(text)) found.push({ path, line: i + 1 });
    });
  }
  return found;
}
