import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readSync, readdirSync, readlinkSync } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { Dossier } from "./dossier.ts";
import { DossierError } from "./errors.ts";
import { isOsNoiseName } from "./names.ts";
import { assertRealDirectory } from "./safe-fs.ts";

/** path (relative, `/`-separated) -> `file:<sha256>`, `dir`, `symlink:<target>` or `other`. */
export type Manifest = Readonly<Record<string, string>>;
export type DossierSnapshot = { checksum: string; files: Manifest };
export type DossierDiff = { changed: string[]; added: string[]; removed: string[] };

/**
 * What a snapshot may cost. `maxEntries`: more paths than this and the snapshot is refused (`too_large`), so the caller treats the
 * dossier as unreadable, never as intact. `hashBytes`: a file larger than this is not read; it is listed as `big:<size>:<mtimeMs>:<ino>`
 * (evidence holds screenshots and traces), so a change of its bytes is seen only when size, time or inode move too.
 */
export type SnapshotLimits = { maxEntries: number; hashBytes: number; totalBytes: number };
/** `totalBytes`: what one snapshot may read in all; over it the snapshot is refused (`too_large`) like one with too many paths. */
export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = Object.freeze({ maxEntries: 5000, hashBytes: 1024 * 1024, totalBytes: 256 * 1024 * 1024 });
const CHUNK = 256 * 1024;

function hashFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const h = createHash("sha256");
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
    return `file:${h.digest("hex")}`;
  } finally {
    closeSync(fd);
  }
}

function walk(dir: string, prefix: string, out: Record<string, string>, limits: SnapshotLimits, spent = { bytes: 0 }): void {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const st = lstatSync(full);
    if (Object.keys(out).length >= limits.maxEntries) throw new DossierError("too_large", `the dossier has more than ${limits.maxEntries} paths`);
    if (st.isSymbolicLink()) out[rel] = `symlink:${readlinkSync(full)}`; // never followed
    else if (st.isDirectory()) {
      out[rel] = "dir";
      walk(full, rel, out, limits, spent);
    } else if (st.isFile()) {
      if (isOsNoiseName(name)) continue; // Finder litter is not tampering
      spent.bytes += st.size > limits.hashBytes ? 0 : st.size;
      if (spent.bytes > limits.totalBytes) throw new DossierError("too_large", `the dossier has more than ${limits.totalBytes} bytes to read`);
      out[rel] = st.size > limits.hashBytes ? `big:${st.size}:${st.mtimeMs}:${st.ino}` : hashFile(full);
    }
    else out[rel] = "other";
  }
}

/**
 * Checksum of the whole dossier: sha256 over every path with its kind and content hash, sorted by path.
 * Symlinks are listed by their target text and never followed. Every file counts, temp files too: take the
 * snapshot while no write is in flight (the engine snapshots before and after a run), or sweep first.
 * Keep the returned `files` to learn afterwards what changed.
 */
export function snapshotDossier(d: Dossier, limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS): DossierSnapshot {
  assertRealDirectory(d.root);
  const files: Record<string, string> = {};
  try {
    walk(d.root, "", files, limits);
  } catch (err) {
    if (err instanceof DossierError) throw err;
    throw new DossierError("io", `cannot checksum ${d.root}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  return { checksum: checksumOf(files), files };
}

function checksumOf(files: Record<string, string>): string {
  const h = createHash("sha256");
  for (const path of Object.keys(files).sort()) h.update(`${path.length}:${path}\0${files[path]}\n`);
  return h.digest("hex");
}

async function hashFileAsync(path: string): Promise<string> {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const h = createHash("sha256");
    const buf = Buffer.alloc(CHUNK);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      h.update(buf.subarray(0, bytesRead));
    }
    return `file:${h.digest("hex")}`;
  } finally {
    await fh.close();
  }
}

async function walkAsync(dir: string, prefix: string, out: Record<string, string>, limits: SnapshotLimits, spent: { bytes: number }): Promise<void> {
  for (const name of (await readdir(dir)).sort()) {
    const full = join(dir, name);
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const st = await lstat(full);
    if (Object.keys(out).length >= limits.maxEntries) throw new DossierError("too_large", `the dossier has more than ${limits.maxEntries} paths`);
    if (st.isSymbolicLink()) out[rel] = `symlink:${await readlink(full)}`;
    else if (st.isDirectory()) {
      out[rel] = "dir";
      await walkAsync(full, rel, out, limits, spent);
    } else if (st.isFile()) {
      if (isOsNoiseName(name)) continue;
      spent.bytes += st.size > limits.hashBytes ? 0 : st.size;
      if (spent.bytes > limits.totalBytes) throw new DossierError("too_large", `the dossier has more than ${limits.totalBytes} bytes to read`);
      out[rel] = st.size > limits.hashBytes ? `big:${st.size}:${st.mtimeMs}:${st.ino}` : await hashFileAsync(full);
    } else out[rel] = "other";
  }
}

/**
 * The same snapshot as `snapshotDossier`, read with asynchronous calls: the event loop turns between two reads, so the renewal of the
 * lease and the lock (same process) runs while a large dossier is hashed. Use this one wherever the engine holds a lease.
 */
export async function snapshotDossierAsync(d: Dossier, limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS): Promise<DossierSnapshot> {
  assertRealDirectory(d.root);
  const files: Record<string, string> = {};
  try {
    await walkAsync(d.root, "", files, limits, { bytes: 0 });
  } catch (err) {
    if (err instanceof DossierError) throw err;
    throw new DossierError("io", `cannot checksum ${d.root}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  return { checksum: checksumOf(files), files };
}

/** What differs between two snapshots, by path. */
export function diffSnapshots(before: DossierSnapshot, after: DossierSnapshot): DossierDiff {
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [path, kind] of Object.entries(after.files)) {
    const old = before.files[path];
    if (old === undefined) added.push(path);
    else if (old !== kind) changed.push(path);
  }
  for (const path of Object.keys(before.files)) if (after.files[path] === undefined) removed.push(path);
  return { changed: changed.sort(), added: added.sort(), removed: removed.sort() };
}

/** Compare the dossier now with a snapshot taken earlier. `intact` is true only when nothing differs. */
export function verifyDossier(d: Dossier, expected: DossierSnapshot): DossierDiff & { intact: boolean; checksum: string } {
  const now = snapshotDossier(d);
  const diff = diffSnapshots(expected, now);
  return { ...diff, intact: now.checksum === expected.checksum, checksum: now.checksum };
}
