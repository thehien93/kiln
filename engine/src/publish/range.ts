import { assertAbsoluteDir, assertSha, runGit } from "../git/index.ts";
import { PublishError } from "./errors.ts";

export const MAX_RANGE_COMMITS = 1000;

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
 * Where a branch left base: the point that "what did this branch change" is
 * measured from. When base has moved on since the fork, base itself is the wrong
 * origin (its own changes would look like the branch's). With no common history
 * the base tip is used.
 */
export async function diffOrigin(gitDir: string, base: string, head: string): Promise<string> {
  assertAbsoluteDir(gitDir, "git dir");
  assertSha(base, "base sha");
  assertSha(head, "head sha");
  const r = await runGit(["merge-base", base, head], { gitDir, okExitCodes: [1] });
  if (r.exitCode !== 0) return base;
  return assertSha(r.stdout.toString("utf8").trim(), "merge base");
}
