import { assertAbsoluteDir, assertRemoteUrl, assertSha, hasCommit } from "../git/index.ts";
import type { PushState, ReconcileOutcome, Store, TaskLock } from "../store/index.ts";
import { assertNoCiChange } from "./ci-guard.ts";
import { makeTokenRedactor } from "./auth-env.ts";
import { PublishError } from "./errors.ts";
import { pushWithLease, readRemoteHead, type RemoteOptions } from "./remote.ts";
import { assertPushRef } from "./ref.ts";
import { assertNoSecrets, type ScanFn } from "./secret-guard.ts";

/** What the routine needs from the store; tests wrap these to stop a process at an exact step. */
export type PushStore = Pick<Store, "reconcilePush" | "beginPush" | "promotePush" | "withTaskLock">;

export interface PushRequest {
  project: string;
  /** engine.git: the repo the head and base live in. */
  engineGit: string;
  remoteUrl: string;
  /** Full ref name, `refs/heads/kiln/<name>`. */
  ref: string;
  head: string;
  /** The base branch tip in engine.git: what the CI guard and the scan compare against. */
  base: string;
  scan: ScanFn;
  /** Per-call git env, e.g. `gitAuthEnv(url, token)`. */
  env?: Readonly<Record<string, string>>;
  /** The token inside `env`, so every message can be scrubbed of it. */
  token?: string;
  maxFileBytes?: number;
  timeoutMs?: number;
  /** Absolute path of a PEM CA bundle for a private https host. */
  caFile?: string;
}

/**
 * Results the caller must handle. None of them is adopted automatically:
 * `foreign`, `missing` and `lease_failed` need a person (spec 4.2, "head PR bị
 * đổi ngoài engine"); only `store.adoptRemote` after that decision moves on.
 */
export type PushResult =
  | { status: "pushed"; head: string; previous: string | null; reconcile: ReconcileOutcome }
  | { status: "unchanged"; head: string; reconcile: ReconcileOutcome }
  | { status: "foreign"; remoteHead: string | null; state: PushState }
  | { status: "missing"; state: PushState }
  | { status: "lease_failed"; remoteHead: string | null; state: PushState };

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new PublishError("ABORTED", "the task lock was lost; push stopped");
}

/**
 * The shared push routine, for a caller that already holds the task lock
 * (`store.withTaskLock`) and passes the lock's signal. Order: local checks,
 * remote head, reconcile, secret scan, pending write, push, promote. Nothing
 * is written to the store for a push that a guard blocks.
 */
export async function pushBranchHeld(
  store: PushStore, signal: AbortSignal | undefined, req: PushRequest,
): Promise<PushResult> {
  const ref = assertPushRef(req.ref);
  const head = assertSha(req.head, "head sha");
  const base = assertSha(req.base, "base sha");
  assertAbsoluteDir(req.engineGit, "engine.git");
  const url = assertRemoteUrl(req.remoteUrl);
  if (typeof req.project !== "string" || req.project === "") {
    throw new PublishError("INVALID_ARGUMENT", "project must be a non-empty string");
  }
  if (!(await hasCommit(req.engineGit, head)) || !(await hasCommit(req.engineGit, base))) {
    throw new PublishError("INVALID_ARGUMENT", "head or base is not a commit in engine.git");
  }
  checkAbort(signal);

  await assertNoCiChange(req.engineGit, base, head);

  const remote: RemoteOptions = {
    gitDir: req.engineGit, url, env: req.env, timeoutMs: req.timeoutMs, caFile: req.caFile,
    redact: req.token ? makeTokenRedactor(req.token) : (s) => s,
  };
  const remoteHead = await readRemoteHead(remote, ref);
  const { outcome, state } = store.reconcilePush(req.project, ref, remoteHead);
  if (outcome === "foreign") return { status: "foreign", remoteHead, state };
  if (outcome === "missing") return { status: "missing", state };
  if (remoteHead === head) return { status: "unchanged", head, reconcile: outcome };

  // Commits the remote has were checked when they were pushed; scan what it lacks.
  const alreadyPushed = remoteHead !== null && (await hasCommit(req.engineGit, remoteHead)) ? [remoteHead] : [];
  await assertNoSecrets({
    gitDir: req.engineGit, base, head, alreadyPushed, scan: req.scan,
    ...(req.maxFileBytes !== undefined ? { maxFileBytes: req.maxFileBytes } : {}),
  });
  checkAbort(signal);

  const pending = store.beginPush(req.project, ref, head);
  const attempt = await pushWithLease(remote, ref, head, pending.lastPushedSha);
  if (attempt.kind === "stale") {
    const now = await readRemoteHead(remote, ref);
    return { status: "lease_failed", remoteHead: now, state: pending };
  }
  if (attempt.kind === "rejected") {
    throw new PublishError("PUSH_REJECTED", `the remote rejected the push: ${attempt.reason}`, {
      details: { reason: attempt.reason },
    });
  }
  store.promotePush(req.project, ref);
  return { status: "pushed", head, previous: pending.lastPushedSha, reconcile: outcome };
}

/** `pushBranchHeld` under the per-task lock. Do not call it from inside `withTaskLock`: the lock is not reentrant. */
export async function pushBranch(store: PushStore, taskId: string, req: PushRequest): Promise<PushResult> {
  return await store.withTaskLock(taskId, (_lock: TaskLock, signal: AbortSignal) => pushBranchHeld(store, signal, req));
}
