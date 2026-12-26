import { randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { DossierError } from "./errors.ts";
import { TEMP_SUFFIX, checkSegment, isOsNoiseName } from "./names.ts";

/**
 * File access under one dossier root that never follows a symlink: every component below the root is
 * lstat'ed and files are opened with O_NOFOLLOW. Only the engine writes the dossier (spec 5.1, H6), so a
 * symlink there is stale or planted: it is refused, never followed. A process racing the engine inside
 * the dossier is out of scope, because the agent has no access to it.
 */

export type WriteStage = "partial" | "synced";
export type WriteOptions = {
  /** `create` fails with `exists` instead of replacing (handoffs, evidence); `replace` swaps atomically. */
  mode: "create" | "replace";
  /** Test hook, called synchronously inside the write: after half the bytes, and after fsync before the rename. */
  onStage?: (stage: WriteStage) => void;
};

function errno(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : undefined;
}

function io(action: string, path: string, err: unknown): DossierError {
  return new DossierError("io", `${action} ${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/** The path must be a real directory: absent, a symlink or a file are errors. */
export function assertRealDirectory(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if (errno(err) === "ENOENT") throw new DossierError("missing", `no directory at ${path}`);
    throw io("lstat", path, err);
  }
  if (st.isSymbolicLink()) throw new DossierError("symlink", `${path} is a symlink`);
  if (!st.isDirectory()) throw new DossierError("not_directory", `${path} is not a directory`);
}

/** `root/segments...`, created one component at a time when `create`. Every component is checked. */
export function resolveDir(root: string, segments: readonly string[], create: boolean): string {
  assertRealDirectory(root);
  let current = root;
  for (const raw of segments) {
    current = join(current, checkSegment(raw));
    if (create) {
      try {
        mkdirSync(current);
      } catch (err) {
        if (errno(err) !== "EEXIST") throw io("mkdir", current, err);
      }
    }
    assertRealDirectory(current);
  }
  return current;
}

function fsyncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAll(fd: number, data: Uint8Array, onStage?: (s: WriteStage) => void): void {
  const half = Math.floor(data.length / 2);
  let offset = 0;
  let announced = false;
  while (offset < data.length) {
    const end = onStage !== undefined && !announced && half > 0 ? half : data.length;
    offset += writeSync(fd, data, offset, end - offset);
    if (onStage !== undefined && !announced && offset >= half) {
      announced = true;
      onStage("partial");
    }
  }
  fsyncSync(fd);
}

function refuseExisting(target: string, mode: "create" | "replace"): void {
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) throw new DossierError("symlink", `${target} is a symlink`);
    if (mode === "create") throw new DossierError("exists", `${target} already exists`);
  } catch (err) {
    if (err instanceof DossierError) throw err;
    if (errno(err) !== "ENOENT") throw io("lstat", target, err);
  }
}

const watchers = new Map<string, Set<Set<string>>>();

/**
 * Every path (and its parent directories) that this process writes under `root` from now on, as relative `/` paths, until the returned
 * function is called: it returns them. This is how the engine's own writes are told from a write it did not make (checksum.ts).
 */
export function watchWrites(root: string): () => ReadonlySet<string> {
  const mine = new Set<string>();
  const all = watchers.get(root) ?? new Set<Set<string>>();
  all.add(mine);
  watchers.set(root, all);
  return () => {
    all.delete(mine);
    if (all.size === 0) watchers.delete(root);
    return mine;
  };
}

function noteWrite(root: string, segments: readonly string[]): void {
  const all = watchers.get(root);
  if (all === undefined) return;
  for (let i = 1; i <= segments.length; i++) for (const w of all) w.add(segments.slice(0, i).join("/"));
}

/**
 * Temp file in the same directory, fsync, then rename (`replace`) or hard link (`create`, which fails
 * atomically with `exists` when two writers race), then fsync of the directory. After a crash the target
 * is the old file or the complete new one; only a `.kiln-tmp` leftover can remain.
 */
export function writeFileAtomic(root: string, segments: readonly string[], data: Uint8Array, options: WriteOptions): void {
  const name = checkSegment(segments[segments.length - 1] ?? "");
  const dir = resolveDir(root, segments.slice(0, -1), true);
  noteWrite(root, segments); // also when the write fails below: the engine made the directories
  const target = join(dir, name);
  refuseExisting(target, options.mode);
  const temp = join(dir, `.${name}.${process.pid}-${randomBytes(6).toString("hex")}${TEMP_SUFFIX}`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeAll(fd, data, options.onStage);
    closeSync(fd);
    fd = undefined;
    options.onStage?.("synced");
    if (options.mode === "create") {
      try {
        linkSync(temp, target);
      } catch (err) {
        if (errno(err) === "EEXIST") throw new DossierError("exists", `${target} already exists`);
        throw err;
      }
    } else {
      renameSync(temp, target);
    }
    fsyncDir(dir);
  } catch (err) {
    if (err instanceof DossierError) throw err;
    throw io("write", target, err);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch (err) {
      // After a rename the temp name is already gone; another failure must not hide the original error.
      if (errno(err) !== "ENOENT") process.emitWarning(`could not remove ${temp}: ${String(err)}`);
    }
  }
}

/** Read a regular file, refusing symlinks and anything over maxBytes. Undefined when the file is absent. */
export function readFileSafe(root: string, segments: readonly string[], maxBytes: number): Buffer | undefined {
  const name = checkSegment(segments[segments.length - 1] ?? "");
  let dir: string;
  try {
    dir = resolveDir(root, segments.slice(0, -1), false);
  } catch (err) {
    if (err instanceof DossierError && err.code === "missing") return undefined;
    throw err;
  }
  const target = join(dir, name);
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if (errno(err) === "ENOENT") return undefined;
    if (errno(err) === "ELOOP") throw new DossierError("symlink", `${target} is a symlink`);
    throw io("open", target, err);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new DossierError("not_directory", `${target} is not a regular file`);
    if (st.size > maxBytes) throw new DossierError("too_large", `${target} is ${st.size} bytes, limit ${maxBytes}`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/**
 * Append with one write call (O_APPEND), then fsync. A reader that sees a torn last line after a kill must
 * skip it (journal.ts does). Creates the file when absent; refuses a symlink.
 */
export function appendFileSafe(root: string, segments: readonly string[], data: Uint8Array): void {
  const name = checkSegment(segments[segments.length - 1] ?? "");
  const dir = resolveDir(root, segments.slice(0, -1), true);
  noteWrite(root, segments);
  const target = join(dir, name);
  let existed = true;
  try {
    if (lstatSync(target).isSymbolicLink()) throw new DossierError("symlink", `${target} is a symlink`);
  } catch (err) {
    if (err instanceof DossierError) throw err;
    if (errno(err) !== "ENOENT") throw io("lstat", target, err);
    existed = false;
  }
  try {
    const fd = openSync(target, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      let off = 0;
      while (off < data.length) off += writeSync(fd, data, off, data.length - off);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!existed) fsyncDir(dir);
  } catch (err) {
    throw io("append", target, err);
  }
}

/** Entries of a directory (temp files hidden), without following links. A missing directory lists as empty. */
export function listDir(root: string, segments: readonly string[]): Dirent[] {
  let dir: string;
  try {
    dir = resolveDir(root, segments, false);
  } catch (err) {
    if (err instanceof DossierError && err.code === "missing") return [];
    throw err;
  }
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.endsWith(TEMP_SUFFIX) && !(e.isFile() && isOsNoiseName(e.name)));
  } catch (err) {
    throw io("readdir", dir, err);
  }
}
