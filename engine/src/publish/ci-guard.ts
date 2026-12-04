import { assertAbsoluteDir, runGit } from "../git/index.ts";
import { isCiPath } from "./ci-paths.ts";
import { PINNED_DIFF_FLAGS, PINNED_GLOBAL } from "./diff-pins.ts";
import { PublishError, safePath } from "./errors.ts";
import { commitsInRange } from "./range.ts";

export { commitsInRange, MAX_RANGE_COMMITS } from "./range.ts";

const MAX_LISTED = 20;

/**
 * Every CI path touched by any commit the push sends. A push sends each commit,
 * so the final diff is not enough: a commit that adds a workflow and a later one
 * that removes it leaves no trace in base..head but the workflow was sent.
 *
 * Why this alone covers the net change too: a commit that is reachable from
 * `head` but not from `base` is in this list, and any path whose content differs
 * between the fork point and `head` differs across some edge from such a commit
 * to one of its parents (every commit between the fork point and `head` is
 * outside base's history, or it would be a better fork point). `-m` makes merge
 * commits report each parent's diff, `--root` makes a root commit report its
 * whole tree. base's own later changes are not in the list, so they never block.
 */
export async function ciPathsTouched(gitDir: string, base: string, head: string): Promise<string[]> {
  assertAbsoluteDir(gitDir, "git dir");
  const commits = await commitsInRange(gitDir, base, head);
  if (commits.length === 0) return [];
  const r = await runGit(
    [
      ...PINNED_GLOBAL, "diff-tree", "--stdin", "-r", "-m", "--root", "--name-only", "-z", "--no-commit-id",
      ...PINNED_DIFF_FLAGS,
    ],
    { gitDir, input: `${commits.join("\n")}\n` },
  );
  const paths = new Set<string>();
  for (const p of r.stdout.toString("utf8").split("\0")) if (p !== "") paths.add(p);
  return [...paths].filter(isCiPath).sort();
}

/** Throws CI_PATH_BLOCKED when any commit in the push touches a CI config path. */
export async function assertNoCiChange(gitDir: string, base: string, head: string): Promise<void> {
  const hits = await ciPathsTouched(gitDir, base, head);
  if (hits.length === 0) return;
  const shown = hits.slice(0, MAX_LISTED).map(safePath);
  const more = hits.length > MAX_LISTED ? ", ..." : "";
  throw new PublishError("CI_PATH_BLOCKED", `push touches CI configuration: ${shown.join(", ")}${more}`, {
    details: { paths: shown, total: hits.length },
  });
}
