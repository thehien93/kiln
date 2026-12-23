import { lstat } from "node:fs/promises";
import { dirTreeSource } from "../guardrails/tree-source.ts";
import type { TreeEntry, TreeSource } from "../guardrails/tree-source.ts";
import { GithubError } from "./github.ts";
import type { GithubClient } from "./github.ts";
import { readContentsFile, readContentsList } from "./shapes.ts";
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
