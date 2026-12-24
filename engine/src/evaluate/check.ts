import { createContainer, execInContainer, startContainer } from "../workspace/index.ts";
import type { ContainerHandle } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { assertSha, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { parseBundleHeader } from "../transfer/bundle.ts";
import { TransferError } from "../transfer/index.ts";
import { gitCmd } from "../transfer/runner.ts";
import { EVAL_CHECKOUT } from "./config.ts";
import { freezeEval, walkLimitEnv } from "./container.ts";
import type { EvalBox, WalkLimits } from "./container.ts";
import { DOCKER_CALL_MS } from "../verify/docker-run.ts";
import { EvaluateFailure } from "./errors.ts";
import { treeViolations } from "./integrity.ts";

const WALKER = "/opt/kiln/kiln-tree-walk.mjs";
const MAX_WALK_BYTES = 48 * 1024 * 1024;
/** Output folders where NEW files are allowed (a test run's reports). One exact top-level name each. */
export const ALLOWED_OUTPUT_DIRS: readonly string[] = ["test-results"];

const unverifiable = (why: string): EvaluateFailure => new EvaluateFailure("checkout_unverifiable", `the evaluator checkout could not be checked: ${why}`);

/** `git ls-tree` of the exact sha in engine.git: the expected files, from a repo no container can write. */
async function expectedTree(project: ProjectGit, sha: string): Promise<Buffer> {
  try {
    return (await runGit(["ls-tree", "-r", "-z", "--full-tree", sha], { gitDir: project.engineGit, maxOutputBytes: MAX_WALK_BYTES })).stdout;
  } catch (e) {
    throw unverifiable(`ls-tree failed: ${String((e as Error).message).slice(0, 120)}`);
  }
}

async function headOf(helper: ContainerHandle): Promise<string> {
  // The bundle header names the commit HEAD points to. Reading it needs no worktree, no index and no config of the checkout; the pack after it is not read.
  const args = gitCmd(EVAL_CHECKOUT, ["bundle", "create", "-", "-1", "HEAD"]);
  const r = await execInContainer(helper, { args, maxOutputBytes: 16 * 1024, timeoutMs: 60_000, env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1" } });
  if (r.exitCode !== 0 && !r.truncated) throw unverifiable("git could not read HEAD");
  try {
    const refs = parseBundleHeader(r.stdout).refs.filter((x) => x.ref === "HEAD");
    if (refs.length !== 1) throw new Error("HEAD is not exactly once in the bundle");
    return refs[0]!.sha;
  } catch (e) {
    if (e instanceof TransferError || e instanceof Error) throw unverifiable(`HEAD unreadable: ${e.message.slice(0, 100)}`);
    throw e;
  }
}

async function withHelper<T>(box: EvalBox, image: string, fn: (c: ContainerHandle) => Promise<T>): Promise<T> {
  const name = `kiln.${box.slot.key}.evalcheck`;
  try {
    const c = await createContainer({
      name, image, labels: { ...box.slot.labels, "kiln.role": "evalcheck" }, network: box.slot.network, user: "10001:10001", workdir: EVAL_CHECKOUT,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" }, command: ["sleep", "infinity"],
      mounts: [{ type: "volume", source: box.volume, target: EVAL_CHECKOUT, readonly: true }], tmpfs: [{ target: "/tmp", sizeMb: 64, uid: 10001 }],
    });
    await startContainer(c);
    return await fn(c);
  } catch (e) {
    if (e instanceof EvaluateFailure) throw e;
    throw unverifiable(String((e as Error).message).slice(0, 160));
  } finally {
    await docker(["rm", "-f", name], { timeoutMs: DOCKER_CALL_MS }).catch(() => { throw new EvaluateFailure("cleanup_failed", `the helper container ${name} could not be removed`); });
  }
}

/**
 * After the run, before the verdict is used (spec 7.4 rule 6): stop the eval container, then read its checkout from
 * a fresh container that mounts the volume read-only. HEAD must be `sha`, and the files must equal `git ls-tree`
 * of `sha` taken from engine.git (see integrity.ts), apart from new files under an allowed output folder.
 * Anything else: checkout_changed (policy), and the caller drops the verdict. Cannot be read: checkout_unverifiable (infra).
 */
export async function checkEvalCheckout(project: ProjectGit, box: EvalBox, o: { sha: string; image: string; outputDirs?: readonly string[]; walkLimits?: WalkLimits }): Promise<void> {
  const sha = assertSha(o.sha, "sha");
  await freezeEval(box);
  const want = await expectedTree(project, sha);
  await withHelper(box, o.image, async (helper) => {
    const head = await headOf(helper);
    if (head !== sha) throw new EvaluateFailure("checkout_changed", `HEAD of the evaluator checkout moved to ${head.slice(0, 12)}`);
    const w = await execInContainer(helper, { args: ["node", WALKER, EVAL_CHECKOUT], maxOutputBytes: MAX_WALK_BYTES, timeoutMs: 120_000, ...(o.walkLimits === undefined ? {} : { env: walkLimitEnv(o.walkLimits) }) });
    // Exit 3 is "over a limit" only (kiln-limits.mjs). Either the head was already that big, or the evaluator wrote that much into
    // the checkout: both are about the head and the run, not a machine fault, so a retry would only pay for the same run again.
    if (!w.truncated && w.timedOut !== true && w.exitCode === 3) throw new EvaluateFailure("checkout_refused", `the evaluator checkout is over a limit: ${w.stderr.toString().slice(0, 120)}`);
    if (w.truncated || w.timedOut === true || w.exitCode !== 0) throw unverifiable(`the tree walk ended with ${w.exitCode}: ${w.stderr.toString().slice(0, 120)}`);
    let found;
    try {
      found = treeViolations(want, w.stdout, o.outputDirs ?? ALLOWED_OUTPUT_DIRS, true);
    } catch (e) {
      throw unverifiable(String((e as Error).message).slice(0, 120));
    }
    if (found.length > 0) {
      const shown = found.slice(0, 5).map((v) => `${v.why} ${v.path}`).join(", ");
      throw new EvaluateFailure("checkout_changed", `the evaluator changed its checkout (${found.length}): ${shown}`);
    }
  });
}
