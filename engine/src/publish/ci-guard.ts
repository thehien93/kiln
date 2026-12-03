import { assertAbsoluteDir, assertSha, changedPaths, runGit } from "../git/index.ts";
import { isCiPath } from "./ci-paths.ts";
import { PublishError, safePath } from "./errors.ts";

export const MAX_RANGE_COMMITS = 1000;
const MAX_LISTED = 20;

/** Commits a push of `head` would send on top of `base`, oldest first. */
export async function commitsInRange(
  gitDir: string, base: string, head: string, exclude: readonly string[] = [],
): Promise<string[]> {
  assertSha(base, "base sha");
  assertSha(head, "head sha");
  for (const e of exclude) assertSha(e, "excluded sha");
  const r = await runGit(
    ["rev-list", "--reverse", `--max-count=${MAX_RANGE_COMMITS + 1}`, head, `^${base}`, ...exclude.map((e) => `^${e}`), "--"],
    { gitDir },
  );
  const commits = r.stdout.toString("utf8").split("\n").filter((l) => l !== "");
  if (commits.length > MAX_RANGE_COMMITS) {
    throw new PublishError("RANGE_TOO_LARGE", `more than ${MAX_RANGE_COMMITS} commits to push`, {
      details: { limit: MAX_RANGE_COMMITS },
    });
  }
  return commits;
}

/**
 * Every CI path touched by the push. A push sends each commit, so the final
 * diff is not enough: a commit that adds a workflow and a later one that
 * removes it leaves no trace in base..head but the workflow was still sent.
 * `-m` makes merge commits report their diff against each parent.
 */
export async function ciPathsTouched(gitDir: string, base: string, head: string): Promise<string[]> {
  assertAbsoluteDir(gitDir, "git dir");
  const commits = await commitsInRange(gitDir, base, head);
  const paths = new Set<string>(await changedPaths(gitDir, base, head));
  if (commits.length > 0) {
    const r = await runGit(
      ["diff-tree", "--stdin", "-r", "-m", "--root", "--no-renames", "--name-only", "-z", "--no-commit-id", "--no-ext-diff"],
      { gitDir, input: `${commits.join("\n")}\n` },
    );
    for (const p of r.stdout.toString("utf8").split("\0")) if (p !== "") paths.add(p);
  }
  return [...paths].filter(isCiPath).sort();
}

/** Throws CI_PATH_BLOCKED when any commit in base..head touches a CI config path. */
export async function assertNoCiChange(gitDir: string, base: string, head: string): Promise<void> {
  const hits = await ciPathsTouched(gitDir, base, head);
  if (hits.length === 0) return;
  const shown = hits.slice(0, MAX_LISTED).map(safePath);
  const more = hits.length > MAX_LISTED ? ", ..." : "";
  throw new PublishError("CI_PATH_BLOCKED", `push touches CI configuration: ${shown.join(", ")}${more}`, {
    details: { paths: shown, total: hits.length },
  });
}
