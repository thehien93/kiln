// Spec 7.4 step (4): empty the writable paths of a checkout, and make sure each exists as a real directory
// (a mount point for the verify container). Usage: node kiln-prepare.mjs <root> <relative path>...
// Hostile input: a path, or a parent of it, may be a symlink or a file in the checkout, and an install may
// have left directories with mode 500 or 555 inside it. A symlink or file on the way is removed (the link
// itself, never its target) and replaced by a directory; this process owns what it removes, so it gives
// itself write permission first. Never follows a symlink.
// Exit codes: 0 done, 2 bad usage, 3 the tree made it impossible to empty or create a path (a fail of the
// head: only the errors listed in HEAD_FAULT), 4 a host I/O error (EIO, EROFS, ENOSPC, ... anything not
// listed: infrastructure, not a verdict), 1 anything else.
import { chmodSync, lstatSync, mkdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { firstNames } from "./kiln-walk.mjs";

const HEAD_FAULT = new Set(["EACCES", "EPERM", "ENAMETOOLONG", "ENOTEMPTY", "ELOOP", "ENOTDIR", "EISDIR", "EEXIST", "EBUSY", "EMLINK"]);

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

function openDir(path) {
  chmodSync(path, lstatSync(path).mode | 0o700);
}

const BATCH = 1000;
const SLASH = Buffer.from("/");

// A directory is emptied BATCH names at a time (never read whole: a hostile directory may hold millions), each pass
// removes at least one entry or throws, so it ends. Names are Buffers, so a name that is not UTF-8 is removed by its bytes.
function removeTree(path) {
  if (kind(path) === "dir") {
    openDir(path);
    const base = Buffer.isBuffer(path) ? path : Buffer.from(path);
    for (let names = firstNames(path, BATCH); names.length > 0; names = firstNames(path, BATCH)) {
      for (const name of names) removeTree(Buffer.concat([base, SLASH, name]));
    }
    rmdirSync(path);
  } else {
    unlinkSync(path);
  }
}

function prepare(rel) {
  const parts = rel.split("/").filter((p) => p !== "");
  if (rel.startsWith("/") || parts.length === 0 || parts.some((p) => p === "." || p === "..")) {
    process.stderr.write(`invalid path: ${JSON.stringify(rel)}\n`);
    process.exit(2);
  }
  let current = root;
  for (const [i, part] of parts.entries()) {
    const parent = current;
    current = join(current, part);
    const k = kind(current);
    openDir(parent);
    if (i === parts.length - 1) {
      if (k !== "none") removeTree(current);
      mkdirSync(current);
    } else if (k === "link" || k === "other") {
      unlinkSync(current);
      mkdirSync(current);
    } else if (k === "none") {
      mkdirSync(current);
    }
  }
}

for (const rel of paths) {
  try {
    prepare(rel);
  } catch (error) {
    const head = HEAD_FAULT.has(error.code);
    process.stderr.write(`cannot empty or create ${JSON.stringify(rel)}: ${error.code ?? error.message}\n`);
    process.exit(head ? 3 : 4);
  }
}
