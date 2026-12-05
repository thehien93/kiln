import { commitFiles, type Files } from "../../git/test-helpers.ts";
import { runGit } from "../../git/index.ts";

/** A commit with any number of parents (none: a root commit), for histories that commitFiles cannot build. */
export async function commitTree(
  git: string, files: Files, parents: readonly string[], opts: { date?: string; message?: string } = {},
): Promise<string> {
  const scratch = await commitFiles(git, files);
  const tree = (await runGit(["rev-parse", `${scratch}^{tree}`], { gitDir: git })).stdout.toString().trim();
  const date = opts.date ?? "2026-01-03T00:00:00Z";
  const r = await runGit(
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", opts.message ?? "m"],
    { gitDir: git, env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
  );
  return r.stdout.toString().trim();
}

export async function setConfig(git: string, key: string, value: string): Promise<void> {
  await runGit(["config", "--local", key, value], { gitDir: git });
}
