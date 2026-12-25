import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readSync, readdirSync, readlinkSync } from "node:fs";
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
export type SnapshotLimits = { maxEntries: number; hashBytes: number };
export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = Object.freeze({ maxEntries: 5000, hashBytes: 4 * 1024 * 1024 });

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

function walk(dir: string, prefix: string, out: Record<string, string>, limits: SnapshotLimits): void {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const st = lstatSync(full);
    if (Object.keys(out).length >= limits.maxEntries) throw new DossierError("too_large", `the dossier has more than ${limits.maxEntries} paths`);
    if (st.isSymbolicLink()) out[rel] = `symlink:${readlinkSync(full)}`; // never followed
    else if (st.isDirectory()) {
      out[rel] = "dir";
      walk(full, rel, out, limits);
    } else if (st.isFile()) {
      if (isOsNoiseName(name)) continue; // Finder litter is not tampering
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
  const h = createHash("sha256");
  for (const path of Object.keys(files).sort()) h.update(`${path.length}:${path}\0${files[path]}\n`);
  return { checksum: h.digest("hex"), files };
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
