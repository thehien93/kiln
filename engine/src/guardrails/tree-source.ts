import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { GitError } from "../git/errors.ts";
import { readFileAt, runGit } from "../git/index.ts";
import { assertSha } from "../git/validate.ts";
import { MAX_LINK_TARGET_BYTES, linkTargetProblem } from "./link-rule.ts";

/** What a path in the tree is. Symlinks and submodules are never followed or read. */
export type TreeEntry = {
  path: string;
  kind: "file" | "symlink" | "submodule";
  /** The name is not valid UTF-8; `path` is the lossy decoding (U+FFFD) and the file cannot be opened by it. */
  invalidName?: true;
  /** The git mode ("100644", "100755", ...) when the source knows it; a file without one is taken as "100644". */
  mode?: string;
};

const STRICT = new TextDecoder("utf-8", { fatal: true });
const LOSSY = new TextDecoder("utf-8", { fatal: false });

function decodeName(raw: Uint8Array): { path: string; invalid: boolean } {
  try {
    return { path: STRICT.decode(raw), invalid: false };
  } catch {
    return { path: LOSSY.decode(raw), invalid: true };
  }
}

/**
 * Where a scan reads from. The engine never reads a workspace from the host (spec 7.4 I7): its source is a SHA
 * in `engine.git`. A directory source exists for `kiln doctor` and for tests.
 * `read` returns undefined for a path that is not a regular file of this tree, and throws when the file is
 * over the source's size limit (GitError OUTPUT_LIMIT for git, ScanLimitError for a directory).
 */
export interface TreeSource {
  list(): Promise<TreeEntry[]>;
  read(path: string): Promise<Buffer | undefined>;
  /**
   * The target of a symlink of this tree, or undefined when the path is not a symlink here or its target cannot be one (empty, NUL,
   * not UTF-8). A source without it cannot show a link target: the scan then reports every guarded link. Throws (GitError OUTPUT_LIMIT / ScanLimitError) over MAX_LINK_TARGET_BYTES. The link is never followed.
   */
  readLink?(path: string): Promise<string | undefined>;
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
  const oids = new Map<string, string>();
  const list = async (): Promise<TreeEntry[]> => {
    const r = await runGit(["ls-tree", "-r", "-z", "--full-tree", sha], { gitDir, maxOutputBytes: MAX_LISTING_BYTES });
    const entries: TreeEntry[] = [];
    const buf = r.stdout;
    for (let start = 0; start < buf.length; ) {
      let end = buf.indexOf(0, start);
      if (end < 0) end = buf.length;
      const rec = buf.subarray(start, end);
      start = end + 1;
      const tab = rec.indexOf(9);
      if (tab < 0) throw new GitError("GIT_FAILED", "unexpected ls-tree record");
      const head = rec.subarray(0, tab).toString("latin1").split(" ");
      const mode = head[0] as string;
      const kind = mode === "120000" ? "symlink" : mode === "160000" ? "submodule" : "file";
      const name = decodeName(rec.subarray(tab + 1));
      entries.push({ path: name.path, kind, mode, ...(name.invalid ? { invalidName: true as const } : {}) });
      if (kind === "symlink" && !name.invalid) oids.set(name.path, head[2] as string);
    }
    listed = new Map(entries.filter((e) => e.invalidName !== true).map((e) => [e.path, e.kind]));
    return entries;
  };
  return {
    list,
    async read(path) {
      if (listed === undefined) await list();
      if (listed?.get(path) !== "file") return undefined;
      return readFileAt(gitDir, sha, path, { maxBytes: max });
    },
    async readLink(path) {
      if (listed === undefined) await list();
      const oid = oids.get(path);
      if (oid === undefined) return undefined;
      const bytes = (await runGit(["cat-file", "blob", oid], { gitDir, maxOutputBytes: MAX_LINK_TARGET_BYTES })).stdout;
      return linkTargetProblem(bytes) === undefined ? bytes.toString("utf8") : undefined;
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
        for (const e of await readdir(rel === "" ? root : `${root}/${rel}`, { withFileTypes: true, encoding: "buffer" })) {
          const name = decodeName(e.name);
          const path = rel === "" ? name.path : `${rel}/${name.path}`;
          if (name.invalid) {
            // Cannot be opened by its decoded name, and a directory cannot be walked: report it, do not descend.
            out.push({ path, kind: e.isSymbolicLink() ? "symlink" : "file", invalidName: true });
          } else if (e.isSymbolicLink()) out.push({ path, kind: "symlink" });
          else if (e.isDirectory()) {
            if (!SKIP.has(name.path)) await walk(path);
          } else if (e.isFile()) out.push({ path, kind: "file", mode: ((await lstat(`${root}/${path}`)).mode & 0o111) !== 0 ? "100755" : "100644" });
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
    async readLink(path) {
      const st = await lstat(`${root}/${path}`);
      if (!st.isSymbolicLink()) return undefined;
      const bytes = await readlink(`${root}/${path}`, { encoding: "buffer" });
      if (bytes.length > MAX_LINK_TARGET_BYTES) throw new ScanLimitError(path, MAX_LINK_TARGET_BYTES);
      return linkTargetProblem(bytes) === undefined ? bytes.toString("utf8") : undefined;
    },
  };
}
