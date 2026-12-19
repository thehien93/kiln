// Spec 7.4 steps (3) and (6): the integrity check of a checkout, without git and without running any code of the
// head. Usage: node kiln-integrity.mjs <checkout> <grader> <max entries> <max output bytes> [<dependency path>...]
//
// It never follows a symlink (lstat only, and every parent of a path is lstat-ed too). It prints, one record per
// line, with every path as base64 of its bytes (a hostile name cannot break the format):
//   E <path> <type> <mode octal> <nlink> <size>   an entry of the checkout (type f file, d dir, l symlink, o other)
//   T <path> <target>                              where a symlink points (base64), right after its E record
//   X <path> <reason>                              a file of <grader> that the checkout does not hold unchanged
//                                                  (missing, parent, notfile, nlink, mode, size, content, unreadable),
//                                                  or a problem with a dependency path (depnotdir) or an unreadable dir
//   END <number of E records>
// The decision is the engine's: it matches the E records against the guardrail globs. Entries below a dependency
// path are not listed (their content is bound by the lockfile, spec 7.3), but the dependency path itself must be a
// real directory.
// Memory is bounded by the arguments: a directory is read entry by entry against the remaining entry budget.
// Exit codes: 0 done (END printed), 2 bad usage or an unusable <grader> (infrastructure), 4 a host I/O error (EIO, EMFILE,
// ENOSPC ... anything that the head's tree cannot cause: infrastructure, never a verdict), 20 more entries than allowed,
// 21 more output than allowed. Anything else is a failure of this helper (infrastructure).
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isHeadFault } from "./kiln-integrity-faults.mjs";
import { TooManyEntries, listNames } from "./kiln-walk.mjs";

const [checkout, grader, maxEntriesText, maxBytesText, ...skipArgs] = process.argv.slice(2);
const maxEntries = Number(maxEntriesText);
const maxBytes = Number(maxBytesText);
if (!checkout || !grader || !Number.isInteger(maxEntries) || maxEntries < 1 || !Number.isInteger(maxBytes) || maxBytes < 1024) {
  process.stderr.write("usage: kiln-integrity.mjs <checkout> <grader> <max entries> <max bytes> [<dependency path>...]\n");
  process.exit(2);
}

const skip = new Set(skipArgs);
let entries = 0;
let written = 0;
const chunks = [];

function emit(line) {
  written += Buffer.byteLength(line) + 1;
  if (written > maxBytes) {
    flush();
    process.exit(21);
  }
  chunks.push(line);
  if (chunks.length >= 512) flush();
}

function flush() {
  if (chunks.length === 0) return;
  let out = Buffer.from(`${chunks.join("\n")}\n`);
  chunks.length = 0;
  while (out.length > 0) out = out.subarray(writeSyncAll(out));
}

function writeSyncAll(buf) {
  for (;;) {
    try {
      return writeSync(1, buf);
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
    }
  }
}

function unreadable(path, error) {
  if (!isHeadFault(error.code)) {
    flush();
    process.stderr.write(`host I/O error at ${JSON.stringify(String(path).slice(0, 80))}: ${error.code ?? error.message}\n`);
    process.exit(4);
  }
  emit(`X ${b64(path)} unreadable:${error.code}`);
}

const b64 = (rel) => Buffer.from(rel).toString("base64");

function typeOf(stat) {
  return stat.isSymbolicLink() ? "l" : stat.isDirectory() ? "d" : stat.isFile() ? "f" : "o";
}

// Names are Buffers from here on: a name that is not UTF-8 must reach lstat with its own bytes, or the
// lossy string would name another (missing) file and the entry would be reported as unreadable instead of as it is.
const SLASH = Buffer.from("/");
const joinBuf = (rel, name) => (rel.length === 0 ? name : Buffer.concat([rel, SLASH, name]));
const abs = (rel) => (rel.length === 0 ? checkout : Buffer.concat([Buffer.from(`${checkout}/`), rel]));
const skipKeys = new Set(skipArgs.map((a) => Buffer.from(a).toString("latin1")));

/** `T <path> <target>`: where a symlink points, as base64 of its bytes. The engine compares it for guardrail-named links. */
function emitTarget(path) {
  try {
    emit(`T ${b64(path)} ${b64(readlinkSync(abs(path), { encoding: "buffer" }))}`);
  } catch (error) {
    unreadable(path, error);
  }
}

function walk(rel) {
  let names;
  try {
    // Counted while reading: a flat directory of millions of names stops at the budget, it is never held whole.
    names = listNames(abs(rel), maxEntries - entries);
  } catch (error) {
    if (error instanceof TooManyEntries) {
      flush();
      process.exit(20);
    }
    unreadable(rel.length === 0 ? "." : rel, error);
    return;
  }
  for (const name of names.sort(Buffer.compare)) {
    const path = joinBuf(rel, name);
    let stat;
    try {
      stat = lstatSync(abs(path));
    } catch (error) {
      unreadable(path, error);
      continue;
    }
    if (skipKeys.has(path.toString("latin1"))) {
      if (!stat.isDirectory()) emit(`X ${b64(path)} depnotdir`);
      continue;
    }
    if (++entries > maxEntries) {
      flush();
      process.exit(20);
    }
    emit(`E ${b64(path)} ${typeOf(stat)} ${(stat.mode & 0o7777).toString(8)} ${stat.nlink} ${stat.size}`);
    if (stat.isSymbolicLink()) emitTarget(path);
    if (stat.isDirectory()) walk(path);
  }
}

/** lstat of every component, so a symlinked parent is found and never followed. */
function lstatNoFollow(rel) {
  const parts = rel.split("/");
  let current = checkout;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (i < parts.length - 1 && !stat.isDirectory()) return { parent: true };
    if (i === parts.length - 1) return { stat };
  }
  return undefined;
}

// O_NOFOLLOW is a second line behind lstatNoFollow (every component, no follow) and the notfile check: nothing else runs
// in this container and both volumes are read-only, so no link can appear between the lstat and this open. Removing the flag
// changes no behaviour a test can see (an equivalent mutant); it stays so that a future change of the order cannot follow a link.
function sameBytes(a, b) {
  const fa = openSync(a, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let fb;
  try {
    fb = openSync(b, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const sa = fstatSync(fa);
    const sb = fstatSync(fb);
    if (!sa.isFile() || !sb.isFile()) return "notfile";
    if (sa.size !== sb.size) return "size";
    const x = Buffer.alloc(65536);
    const y = Buffer.alloc(65536);
    for (;;) {
      const nx = readSync(fa, x, 0, x.length, null);
      const ny = readSync(fb, y, 0, y.length, null);
      if (nx !== ny || x.compare(y, 0, ny, 0, nx) !== 0) return "content";
      if (nx === 0) return "";
    }
  } finally {
    closeSync(fa);
    if (fb !== undefined) closeSync(fb);
  }
}

function compareFile(rel) {
  let found;
  try {
    found = lstatNoFollow(rel);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") emit(`X ${b64(rel)} missing`);
    else unreadable(rel, error);
    return;
  }
  if (found?.parent) return emit(`X ${b64(rel)} parent`);
  const stat = found.stat;
  if (!stat.isFile()) return emit(`X ${b64(rel)} notfile`);
  if (stat.nlink !== 1) return emit(`X ${b64(rel)} nlink`);
  const want = lstatSync(join(grader, rel));
  if ((stat.mode & 0o7777) !== (want.mode & 0o7777)) return emit(`X ${b64(rel)} mode`);
  try {
    const diff = sameBytes(join(checkout, rel), join(grader, rel));
    if (diff !== "") emit(`X ${b64(rel)} ${diff}`);
  } catch (error) {
    unreadable(rel, error);
  }
}

function walkGrader(rel) {
  const dir = rel === "" ? grader : join(grader, rel);
  // The grader volume is the engine's own export, at most the guarded-file cap; it is bounded, but read the same way.
  for (const name of listNames(dir, 100_000).map(String).sort()) {
    const path = rel === "" ? name : `${rel}/${name}`;
    const stat = lstatSync(join(grader, path));
    if (stat.isDirectory()) walkGrader(path);
    else if (stat.isFile()) compareFile(path);
    else throw new Error(`the grader volume holds a ${typeOf(stat)} at ${path}`);
  }
}

try {
  walkGrader("");
} catch (error) {
  flush();
  process.stderr.write(`cannot read the grader volume: ${error.message}\n`);
  process.exit(2);
}
walk(Buffer.alloc(0));
emit(`END ${entries}`);
flush();
