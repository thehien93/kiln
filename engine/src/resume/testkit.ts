import { join } from "node:path";
import { createProjectRepos, fetchBase, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { KIT_DIR } from "../guardrails/index.ts";
import type { TakeInput } from "./head.ts";

// A remote with `main` and the engine's task branch, and an `engine.git` that fetched both: what a task blocked by a person's push looks like. Test code only.
export const BRANCH = "kiln/site-1";
export const REF = `refs/heads/${BRANCH}`;
export const SCANNER = { modulePath: join(KIT_DIR, "templates/.kiln/lib/secret-scan.mjs"), exportName: "scanText" };

export type World = { root: string; remote: string; git: ProjectGit; base: string; engineHead: string; input: (o?: Partial<TakeInput>) => TakeInput };

/** `repos` is where engine.git is made (a home's `projects/<id>/repos`), or a fresh temporary folder. */
export async function headWorld(repos?: string): Promise<World> {
  const root = await tmp();
  const remote = await initBare(join(root, "remote.git"));
  const base = await commitFiles(remote, { "README.md": "x\n" }, { branch: "main" });
  const engineHead = await commitFiles(remote, { "README.md": "x\n", "a.txt": "engine\n" }, { parent: base, branch: BRANCH });
  const git = await createProjectRepos(repos ?? join(root, "repos"));
  await fetchBase(git, { url: remote, base: "main" });
  await runGit(["fetch", "--quiet", "--", remote, `+${REF}:${REF}`], { gitDir: git.engineGit });
  return { root, remote, git, base, engineHead, input: (o = {}) => ({ remote: { git, url: remote, redact: (t: string) => t }, branch: BRANCH, base, scanner: SCANNER, ...o }) };
}

export async function tip(gitDir: string, ref: string): Promise<string | null> {
  const r = await runGit(["rev-parse", "--verify", "--quiet", ref], { gitDir, okExitCodes: [1] });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

/** A commit of "a person" on the task branch of the remote. */
export function person(w: Pick<World, "remote" | "engineHead">, files: Record<string, unknown>, parent?: string): Promise<string> {
  return commitFiles(w.remote, { "README.md": "x\n", "a.txt": "engine\n", ...files } as never, { parent: parent ?? w.engineHead, branch: BRANCH, message: "by a person" });
}

export const dropWorld = (w: World): Promise<void> => cleanup(w.root);
