import { lstat, readdir, readFile } from "node:fs/promises";
import { GitError } from "../git/errors.ts";
import { readFileAt, runGit } from "../git/index.ts";
import { assertSha } from "../git/validate.ts";

/** What a path in the tree is. Symlinks and submodules are never followed or read. */
export type TreeEntry = { path: string; kind: "file" | "symlink" | "submodule" };

/**
 * Where a scan reads from. The engine never reads a workspace from the host (spec 7.4 I7): its source is a SHA
 * in `engine.git`. A directory source exists for `kiln doctor` and for tests.
 * `read` returns undefined for a path that is not a regular file of this tree, and throws when the file is
 * over the source's size limit (GitError OUTPUT_LIMIT for git, ScanLimitError for a directory).
 */
export interface TreeSource {
  list(): Promise<TreeEntry[]>;
  read(path: string): Promise<Buffer | undefined>;
}

export class ScanLimitError extends Error {
  constructor(path: string, limit: number) {
    super(`${path} is over ${limit} bytes`);
    this.name = "ScanLimitError";
  }
}

export const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const MAX_LISTING_BYTES = 64 * 1024 * 1024;

/** The tree of commit `sha` in `gitDir` (the engine's own repo). Mode 120000 is a symlink, 160000 a submodule. */
export function gitTreeSource(gitDir: string, sha: string, opts: { maxFileBytes?: number } = {}): TreeSource {
  assertSha(sha);
  const max = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  let listed: Map<string, TreeEntry["kind"]> | undefined;
  const list = async (): Promise<TreeEntry[]> => {
    const r = await runGit(["ls-tree", "-r", "-z", "--full-tree", sha], { gitDir, maxOutputBytes: MAX_LISTING_BYTES });
    const entries: TreeEntry[] = [];
    for (const rec of r.stdout.toString("utf8").split("\0")) {
      if (rec === "") continue;
      const tab = rec.indexOf("\t");
      const mode = rec.slice(0, rec.indexOf(" "));
      if (tab < 0) throw new GitError("GIT_FAILED", `unexpected ls-tree record: ${rec.slice(0, 80)}`);
      const kind = mode === "120000" ? "symlink" : mode === "160000" ? "submodule" : "file";
      entries.push({ path: rec.slice(tab + 1), kind });
    }
    listed = new Map(entries.map((e) => [e.path, e.kind]));
    return entries;
  };
  return {
    list,
    async read(path) {
      if (listed === undefined) await list();
      if (listed?.get(path) !== "file") return undefined;
      return readFileAt(gitDir, sha, path, { maxBytes: max });
    },
  };
}

/**
 * A directory on disk, walked with lstat: symlinks are listed as symlinks and never followed. `.git` and
 * `node_modules` are not listed. Not for the engine's decisions about a workspace (I7).
 */
export function dirTreeSource(root: string, opts: { maxFileBytes?: number } = {}): TreeSource {
  const max = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const SKIP = new Set([".git", "node_modules"]);
  return {
    async list() {
      const out: TreeEntry[] = [];
      const walk = async (rel: string): Promise<void> => {
        for (const e of await readdir(rel === "" ? root : `${root}/${rel}`, { withFileTypes: true })) {
          const path = rel === "" ? e.name : `${rel}/${e.name}`;
          if (e.isSymbolicLink()) out.push({ path, kind: "symlink" });
          else if (e.isDirectory()) {
            if (!SKIP.has(e.name)) await walk(path);
          } else if (e.isFile()) out.push({ path, kind: "file" });
        }
      };
      await walk("");
      return out;
    },
    async read(path) {
      const st = await lstat(`${root}/${path}`);
      if (!st.isFile()) return undefined;
      if (st.size > max) throw new ScanLimitError(path, max);
      return readFile(`${root}/${path}`);
    },
  };
}
