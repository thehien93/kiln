import { lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `kiln-filelist-<uid>-<pid>-<random>`: the owner and the engine process are in the name, so a sweep can tell a leftover from a live engine's. */
export const FILELIST_PREFIX = "kiln-filelist-";
const NAME = /^kiln-filelist-(\d+)-(\d+)-[A-Za-z0-9]{6}$/;

export const fileListPrefix = (): string => `${FILELIST_PREFIX}${process.getuid?.() ?? 0}-${process.pid}-`;

export type SweepResult = { removed: string[]; failed: { dir: string; error: string }[]; kept: { dir: string; why: string }[] };

export type SweepOptions = {
  root?: string;
  uid?: number;
  /** Is a process with this pid alive? Default: `process.kill(pid, 0)` (EPERM counts as alive). */
  alive?: (pid: number) => boolean;
  remove?: (dir: string) => Promise<void>;
};

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * At the start of an engine: remove the file-list folders that a dead engine left in the temp folder (`evaluateHead` makes
 * one per evaluation and removes it itself; a crash in between leaves it). Only a folder with the exact name pattern, made by
 * THIS user, that is a real directory (a symbolic link is never followed or removed), and whose engine process is gone.
 * Named limit: a pid that another process has taken over keeps the folder until that process ends (the safe side).
 */
export async function sweepFileListDirs(o: SweepOptions = {}): Promise<SweepResult> {
  const root = o.root ?? tmpdir();
  const uid = o.uid ?? process.getuid?.() ?? 0;
  const alive = o.alive ?? pidAlive;
  const remove = o.remove ?? (async (dir: string) => await rm(dir, { recursive: true, force: true }));
  const out: SweepResult = { removed: [], failed: [], kept: [] };
  for (const name of (await readdir(root)).sort()) {
    const m = NAME.exec(name);
    if (m === null) continue;
    const dir = join(root, name);
    const st = await lstat(dir);
    if (!st.isDirectory()) { out.kept.push({ dir, why: "not a directory (a link or a file is never removed)" }); continue; }
    if (st.uid !== uid || Number(m[1]) !== uid) { out.kept.push({ dir, why: "not made by this user" }); continue; }
    const pid = Number(m[2]);
    if (pid === process.pid || alive(pid)) { out.kept.push({ dir, why: `engine process ${pid} is alive` }); continue; }
    try {
      await remove(dir);
      out.removed.push(dir);
    } catch (e) {
      out.failed.push({ dir, error: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200) });
    }
  }
  return out;
}
