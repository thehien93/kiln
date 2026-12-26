import { GitError, assertSha, runGit, withLock } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { PublishError, POLICY_CODES, assertNoCiChange, assertNoSecrets } from "../publish/index.ts";
import type { ScannerRef } from "../publish/index.ts";
import { readRemoteHead } from "../publish/remote.ts";

// The head of a person (spec 4.2, line 320). The commits of a person are untrusted data: they are fetched into `engine.git` under a name of their
// own, checked against the same guards a push of the engine goes through (CI paths, secrets), and only then become the task's branch.
//
// Order, so that a kill between any two steps is safe: look (full SHA), fetch to a temporary ref, compare, guards, look again, move the task
// ref with a compare-and-set. The SQLite transaction (the expected SHA of the push state, the voiding, the transition) comes after all of it:
// a kill before it leaves the task BLOCKED with a branch that only holds more objects; a rerun starts again from the look.

export type Step = "locked" | "look" | "fetched" | "guarded" | "relook" | "ref-moved" | "dossier" | "committed";

export type RemoteSpec = {
  git: ProjectGit;
  url: string;
  /** Per-call git env that carries the token (or none for a local path in a test). */
  env?: Readonly<Record<string, string>> | undefined;
  redact: (text: string) => string;
};

export type TakeInput = {
  remote: RemoteSpec;
  /** `kiln/app-142`: the branch of the task. */
  branch: string;
  /** The tip of the base branch in `engine.git`, and the scanner of secrets (as the push uses them). */
  base: string;
  scanner: ScannerRef;
  /** The SHA the person named with `--head`: the act is refused when the branch is somewhere else. */
  expect?: string | undefined;
  onStep?: ((step: Step) => Promise<void> | void) | undefined;
};

export type Taken =
  | { kind: "taken"; sha: string | null }
  | { kind: "refused"; code: "moved" | "named-other" | "policy" | "too-large"; message: string };

const short = (sha: string | null): string => (sha === null ? "nothing (the branch does not exist)" : sha.slice(0, 12));
const POLICY = (e: unknown): e is PublishError => e instanceof PublishError && POLICY_CODES.has(e.code);

async function tipOf(gitDir: string, ref: string): Promise<string | null> {
  const r = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { gitDir, okExitCodes: [1] });
  return r.exitCode === 0 ? assertSha(r.stdout.toString("utf8").trim(), "tip") : null;
}

/** The head of the branch on the remote now, by git itself (the route the push takes). */
export async function lookHead(r: RemoteSpec, branch: string): Promise<string | null> {
  return await readRemoteHead({ gitDir: r.git.engineGit, url: r.url, env: r.env, redact: r.redact }, `refs/heads/${branch}`);
}

/**
 * Takes the head the person was shown into `engine.git` as the task branch. `sha: null` means the branch is gone from the remote (a person
 * deleted it): nothing is fetched and the engine's own head is pushed again after the resume. A head that moved while this ran is refused and shown.
 */
export async function takeHead(i: TakeInput): Promise<Taken> {
  const step = async (s: Step): Promise<void> => void (await i.onStep?.(s));
  const own = `refs/heads/${i.branch}`;
  // What engine.git holds NOW is what the final compare-and-set expects: whoever moves the branch in between makes the act refuse.
  const before = await tipOf(i.remote.git.engineGit, own);
  const first = await lookHead(i.remote, i.branch);
  await step("look");
  if (i.expect !== undefined && i.expect !== first) return { kind: "refused", code: "named-other", message: `you named ${short(i.expect)}, the branch is at ${short(first)} now: look at it again and name that head, or run the command without --head` };
  if (first === null) return { kind: "taken", sha: null };
  const temp = `refs/kiln-foreign/${i.branch}`;
  try {
    await runGit(["fetch", "--quiet", "--force", "--no-tags", "--no-recurse-submodules", "--", i.remote.url, `+refs/heads/${i.branch}:${temp}`], { gitDir: i.remote.git.engineGit, ...(i.remote.env === undefined ? {} : { env: i.remote.env }) });
    await step("fetched");
    const got = await tipOf(i.remote.git.engineGit, temp);
    if (got !== first) return { kind: "refused", code: "moved", message: `the branch moved while it was fetched: it was ${short(first)}, the fetch brought ${short(got)}. Nothing was changed; run the command again` };
    await assertNoCiChange(i.remote.git.engineGit, i.base, first);
    await assertNoSecrets({ gitDir: i.remote.git.engineGit, base: i.base, head: first, alreadyPushed: [], scanner: i.scanner });
    await step("guarded");
    const again = await lookHead(i.remote, i.branch);
    await step("relook");
    if (again !== first) return { kind: "refused", code: "moved", message: `the branch moved again: you were shown ${short(first)}, it is at ${short(again)} now. Nothing was changed; look at it and run the command again` };
    await withLock(i.remote.git.lockPath, async () => {
      await runGit(["update-ref", own, first, before ?? "0".repeat(40)], { gitDir: i.remote.git.engineGit });
    });
    // A refusal leaves the temporary ref where it is: the next fetch overwrites it (`+` refspec), and nothing reads it.
    await runGit(["update-ref", "-d", temp], { gitDir: i.remote.git.engineGit });
    await step("ref-moved");
    return { kind: "taken", sha: first };
  } catch (e) {
    if (POLICY(e)) return { kind: "refused", code: e.code === "RANGE_TOO_LARGE" ? "too-large" : "policy", message: `the head ${short(first)} is not taken: ${e.message}` };
    if (e instanceof GitError && e.code === "GIT_FAILED" && /update-ref/.test(e.message)) return { kind: "refused", code: "moved", message: "the task branch in engine.git changed while the head was taken in: nothing was changed; run the command again" };
    throw e;
  }
}
