import type { ProjectGit } from "../git/index.ts";
import { exportBundle } from "./export.ts";
import type { ExportOptions } from "./export.ts";
import { receiveBundle } from "./receive.ts";
import type { ReceiveOptions, ReceivedBundle } from "./receive.ts";
import type { Runner } from "./runner.ts";

export type TransferOptions = ExportOptions & Pick<ReceiveOptions, "destRef" | "expectedOldSha">;

export interface TransferResult extends ReceivedBundle {
  /** True when the runner's tip is still the assigned SHA: nothing was sent and `destRef` was not touched. */
  unchanged: boolean;
}

/**
 * Move the commits of one workspace ref into `engine.git`: export the bundle from the runner, check and
 * fetch it, remove the temp file. Issue 16 reads `commits` to fold them into one checkpoint on
 * `assignedSha` (spec 5.5, H8): `destRef` can be a hidden `refs/kiln/...` ref until that is done.
 */
export async function transferCommits(project: ProjectGit, runner: Runner, opts: TransferOptions): Promise<TransferResult> {
  const out = await exportBundle(runner, opts);
  try {
    if (out.path === null) return { newSha: out.tip, assignedSha: opts.assignedSha, destRef: opts.destRef, commits: [], unchanged: true };
    const got = await receiveBundle(project, out.path, {
      ref: opts.ref, assignedSha: opts.assignedSha, destRef: opts.destRef,
      ...(opts.expectedOldSha === undefined ? {} : { expectedOldSha: opts.expectedOldSha }),
      ...(opts.limits === undefined ? {} : { limits: opts.limits }),
      ...(opts.tmpDir === undefined ? {} : { tmpDir: opts.tmpDir }),
    });
    return { ...got, unchanged: false };
  } finally {
    await out.dispose();
  }
}
