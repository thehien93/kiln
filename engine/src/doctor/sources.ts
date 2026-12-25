import { lstat } from "node:fs/promises";
import { runGitText } from "../git/index.ts";
import { dirTreeSource, gitTreeSource } from "../guardrails/tree-source.ts";
import type { TreeEntry, TreeSource } from "../guardrails/tree-source.ts";
import { GithubError } from "./github.ts";
import type { GithubClient } from "./github.ts";
import { readBlob, readContentsFile, readContentsList, readTree } from "./shapes.ts";
import { MAX_WORKFLOW_BYTES } from "./workflows.ts";

const WORKFLOWS = ".github/workflows";

/** The workflows of commit `sha` as GitHub has them (contents API). The listing is only that one directory, relative to it. */
export function githubWorkflowSource(client: GithubClient, repo: string, sha: string): TreeSource {
  const url = (path: string) => `/repos/${repo}/contents/${path}?ref=${sha}`;
  return {
    async list(): Promise<TreeEntry[]> {
      const res = await client.get(url(WORKFLOWS));
      if (res.status === 404) return [];
      const list = res.status === 200 ? readContentsList(res.body) : undefined;
      if (list === undefined) throw new GithubError("NOT_JSON", `the workflow listing was not usable (status ${res.status})`);
      return list.map((e) => ({ path: e.name, kind: e.type === "file" ? "file" : e.type === "symlink" ? "symlink" : "submodule" }));
    },
    async read(path: string): Promise<Buffer | undefined> {
      const res = await client.get(url(`${WORKFLOWS}/${encodeURIComponent(path)}`));
      const buf = res.status === 200 ? readContentsFile(res.body) : undefined;
      if (buf === undefined) return undefined;
      if (buf.length > MAX_WORKFLOW_BYTES) throw new GithubError("TOO_LARGE", "a workflow file is too large");
      return buf;
    },
  };
}

/** The workflows in a checkout. A symlink for `.github` or `.github/workflows` is refused, not followed (L2). */
export async function localWorkflowSource(root: string): Promise<TreeSource> {
  for (const rel of [".github", WORKFLOWS]) {
    let st;
    try {
      st = await lstat(`${root}/${rel}`);
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return { list: async () => [], read: async () => undefined };
      throw e;
    }
    if (!st.isDirectory()) {
      const refuse = async (): Promise<never> => {
        throw new Error(`${rel} is a ${st.isSymbolicLink() ? "symlink" : "non-directory"}`);
      };
      return { list: refuse, read: refuse };
    }
  }
  return dirTreeSource(`${root}/${WORKFLOWS}`, { maxFileBytes: MAX_WORKFLOW_BYTES });
}

const MAX_REPO_FILE_BYTES = 256 * 1024;

/** The whole tree of commit `sha` as GitHub has it. A truncated list, a bad shape or a blob that is not what the tree said is an error, never a shorter tree. */
export function githubTreeSource(client: GithubClient, repo: string, sha: string): TreeSource {
  const oids = new Map<string, string>();
  let listed: TreeEntry[] | undefined;
  const list = async (): Promise<TreeEntry[]> => {
    if (listed !== undefined) return listed;
    const res = await client.get(`/repos/${repo}/git/trees/${sha}?recursive=1`);
    const tree = res.status === 200 ? readTree(res.body) : undefined;
    if (tree === undefined) throw new GithubError("NOT_JSON", `the tree of the base commit was not usable (status ${res.status})`);
    if (tree.truncated) throw new GithubError("TOO_LARGE", "the tree of the base commit is too large for one GitHub answer");
    for (const t of tree.items) if (t.kind === "file") oids.set(t.path, t.oid);
    listed = tree.items.map((t) => ({ path: t.path, kind: t.kind }));
    return listed;
  };
  return {
    list,
    async read(path) {
      await list();
      const oid = oids.get(path);
      if (oid === undefined) return undefined;
      const res = await client.get(`/repos/${repo}/git/blobs/${oid}`);
      const buf = res.status === 200 ? readBlob(res.body, MAX_REPO_FILE_BYTES) : undefined;
      if (buf === "too_large") throw new GithubError("TOO_LARGE", "a file of the base commit is too large");
      if (buf === undefined) throw new GithubError("NOT_JSON", `a file of the base commit was not usable (status ${res.status})`);
      return buf;
    },
  };
}

export type LocalRepo = {
  source: TreeSource;
  /** The commit that `source` reads; undefined for a working copy. */
  sha: string | undefined;
  /** Why the working copy was read instead of a commit. */
  note: string | undefined;
};

/**
 * A checkout on disk. The base commit of `.git` in `dir` is read when it exists (P10: not the files a branch may have
 * changed); `workingCopy` reads the files themselves, for `install`, whose files are not committed yet. A checkout with
 * no such commit falls back to the working copy and says so.
 */
export async function localRepoSource(dir: string, base: string, workingCopy = false): Promise<LocalRepo> {
  const copy = (note: string | undefined): LocalRepo => ({ source: dirTreeSource(dir, { maxFileBytes: MAX_REPO_FILE_BYTES }), sha: undefined, note });
  if (workingCopy) return copy(undefined);
  try {
    const gitDir = `${dir}/.git`;
    if (!(await lstat(gitDir)).isDirectory()) return copy("the checkout has no .git directory, so the files of the working copy were read for the guardrail check");
    const sha = (await runGitText(["rev-parse", "--verify", "--quiet", `refs/heads/${base}^{commit}`], { gitDir })).trim();
    return { source: gitTreeSource(gitDir, sha, { maxFileBytes: MAX_REPO_FILE_BYTES }), sha, note: undefined };
  } catch {
    return copy(`the base branch ${base} has no commit in this checkout, so the files of the working copy were read for the guardrail check`);
  }
}
