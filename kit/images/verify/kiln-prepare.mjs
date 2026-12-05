// Spec 7.4 step (4): empty the writable paths of a checkout, and make sure each exists as a real directory
// (a mount point for the verify container). Usage: node kiln-prepare.mjs <root> <relative path>...
// Hostile input: a path, or a parent of it, may be a symlink or a file in the checkout. Such a component is
// removed (the link itself, never its target) and replaced by a directory, so the later mount cannot be
// redirected. Never follows a symlink.
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const [root, ...paths] = process.argv.slice(2);
if (!root || paths.length === 0) {
  process.stderr.write("usage: kiln-prepare.mjs <root> <path>...\n");
  process.exit(2);
}
if (!lstatSync(root).isDirectory()) {
  process.stderr.write("root is not a directory\n");
  process.exit(2);
}

function kind(path) {
  try {
    const s = lstatSync(path);
    return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "other";
  } catch (error) {
    if (error.code === "ENOENT") return "none";
    throw error;
  }
}

for (const rel of paths) {
  const parts = rel.split("/").filter((p) => p !== "");
  if (rel.startsWith("/") || parts.length === 0 || parts.some((p) => p === "." || p === "..")) {
    process.stderr.write(`invalid path: ${JSON.stringify(rel)}\n`);
    process.exit(2);
  }
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const k = kind(current);
    if (i === parts.length - 1) {
      if (k !== "none") rmSync(current, { recursive: true, force: true });
      mkdirSync(current);
    } else if (k === "link" || k === "other") {
      rmSync(current, { force: true });
      mkdirSync(current);
    } else if (k === "none") {
      mkdirSync(current);
    }
  }
}
