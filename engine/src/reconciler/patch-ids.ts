import { GitError, assertSha, hasCommit, patchId, runGit } from "../git/index.ts";
import { eventsInForce } from "../state/index.ts";
import type { Task } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import type { ReconcilerDeps } from "./types.ts";

/** The most diff bytes one patch-id reads, and the time one takes. Over either, the answer is a throw: "unknown". */
export const MAX_PATCH_DIFF_BYTES = 64 * 1024 * 1024;
export const PATCH_ID_TIMEOUT_MS = 60_000;
const MAX_EVENTS_READ = 20_000;
const SHA = /^[0-9a-f]{40}$/;

export interface GitPatchIdsOptions {
  store: Store;
  /** `engine.git`: spec 4.6 computes every patch-id there, with the safe settings of `engine/src/git`. */
  gitDir: string;
  /** Fetches the base branch into `gitDir` (`fetchBase`). Called once, only when the merge commit is not there yet: a PR merged after this tick's fetch. */
  fetch?: () => Promise<void>;
  maxDiffBytes?: number;
  timeoutMs?: number;
}

/**
 * The patch-id the accepted evaluation of `task` covered: the optional field `patchId` (40 hex) of its newest `eval.verdict`
 * with `decision: "accept"`. Missing, malformed or too many events: undefined, and `pr-duty` counts that as a mismatch.
 */
export function verifiedPatchId(store: Store, task: Task): string | undefined {
  const all = store.listEvents(task.id);
  if (all.length > MAX_EVENTS_READ) return undefined;
  const events = eventsInForce(all);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== "eval.verdict") continue;
    const p = e.payload as { decision?: unknown; patchId?: unknown } | null;
    if (p?.decision !== "accept") continue;
    return typeof p.patchId === "string" && SHA.test(p.patchId) ? p.patchId : undefined;
  }
  return undefined;
}

async function firstParent(gitDir: string, sha: string): Promise<string | null> {
  const r = await runGit(["rev-list", "--parents", "-n", "1", assertSha(sha)], { gitDir, timeoutMs: 15_000, maxOutputBytes: 4096 });
  const parts = r.stdout.toString("utf8").trim().split(" ");
  if (parts[0] !== sha) throw new GitError("GIT_FAILED", "git rev-list named another commit");
  return parts[1] === undefined ? null : assertSha(parts[1]);
}

/** `ReconcilerDeps["patchIds"]` (#168). `ofMerge` is the patch-id of the merge commit against its first parent; null for a root commit or an empty diff. */
export function gitPatchIds(o: GitPatchIdsOptions): ReconcilerDeps["patchIds"] {
  return {
    verified: (task) => verifiedPatchId(o.store, task),
    async ofMerge(mergeSha) {
      assertSha(mergeSha, "merge sha");
      if (!(await hasCommit(o.gitDir, mergeSha))) {
        await o.fetch?.();
        if (!(await hasCommit(o.gitDir, mergeSha))) throw new GitError("SHA_MISSING", "the merge commit is not in the engine repository, also after a fetch");
      }
      const parent = await firstParent(o.gitDir, mergeSha);
      if (parent === null) return null;
      return await patchId(o.gitDir, parent, mergeSha, { maxDiffBytes: o.maxDiffBytes ?? MAX_PATCH_DIFF_BYTES, timeoutMs: o.timeoutMs ?? PATCH_ID_TIMEOUT_MS });
    },
  };
}
