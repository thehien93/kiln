import { randomBytes } from "node:crypto";
import type { VerifyResult } from "../contract/index.ts";
import { assertSha } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { DEFAULT_LIMITS, checkLimits } from "../workspace/index.ts";
import type { Limits, Slot } from "../workspace/index.ts";
import { claimId, cleanupCtx } from "./docker-run.ts";
import type { MainResult, RunCtx } from "./docker-run.ts";
import { readEvidence } from "./evidence.ts";
import type { Evidence } from "./evidence.ts";
import { ExportRejectedError, VerifyError, VerifyInfraError, VerifyInputError } from "./errors.ts";
import { exportTree } from "./export.ts";
import type { Export, ExportOptions } from "./export.ts";
import { ensureVerifyImage } from "./image.ts";
import { assertVerifyId, commandArgv, normalizeWritablePaths } from "./input.ts";
import { assertKeeperRunning, createVolumes, extractTree, prepareWritable, quiesceRunner, runInstall, runVerify } from "./steps.ts";

export interface VerifyOptions {
  slot: Slot;
  project: ProjectGit;
  /** Full SHA in engine.git: exactly this commit is exported. */
  sha: string;
  /** From project.yaml `commands`: the command words, never given to a shell. */
  commands: { setupInstall: string; verify: string };
  /** From project.yaml `workspace.writable_paths`. */
  writablePaths: readonly string[];
  /** Names the run's resources (label kiln.verify). Default: random. */
  verifyId?: string;
  /** Image tag; default: kiln-verify:<hash>, built when missing. */
  image?: string;
  limits?: Partial<Limits>;
  installTimeoutMs?: number;
  verifyTimeoutMs?: number;
  /** Does `verify` need the network (through the egress proxy)? Default false: none at all. */
  verifyNeedsNetwork?: boolean;
  /** Stop the runner container first (spec 7.4). Default true. It stays stopped; the caller starts it again if needed. */
  stopRunner?: boolean;
  export?: ExportOptions;
  /** Extra labels on the image when it is built (tests). */
  labels?: Readonly<Record<string, string>>;
}

export type VerifyOutcome = "passed" | "failed" | "timed_out";
export type VerifyStage = "export" | "install" | "verify";

export interface VerifyReport {
  /** `timed_out` counts as a failure for every decision: use `passed`. */
  outcome: VerifyOutcome;
  passed: boolean;
  sha: string;
  verifyId: string;
  stage: VerifyStage;
  /** Exit code of the top-level process of the stage; null when it timed out or never ran. */
  exitCode: number | null;
  oomKilled: boolean;
  /** One line for people and logs. */
  reason: string;
  /**
   * What verify.json held. It can never turn a failure into a pass. `unusable` means missing, a symlink,
   * FIFO, directory, too large or invalid; with exit 0 that vetoes the pass (see `vetoed`).
   */
  evidence: Evidence | { state: "not_collected" };
  /** True when `verify` exited 0 but the outcome is `failed` because the evidence is missing, unusable or says failed. */
  vetoed: boolean;
  /** Whether valid evidence matches the exit code; undefined when there is none. */
  evidenceAgrees?: boolean;
  /** For the brief (spec 5.3 item 5), set for a failure: the evidence when valid and failing, else an engine-written failing result. */
  briefResult: VerifyResult | null;
  /** Last output of the stage container. Untrusted text. */
  logTail: string;
  durationMs: number;
  /** True when resources of this run could not be removed: call cleanupVerify(verifyId) or destroySlot. */
  cleanupFailed: boolean;
}

const MIN = 60_000;
const MAX_TIMEOUT = 24 * 60 * MIN;

function timeout(v: number | undefined, fallback: number, what: string): number {
  const ms = v ?? fallback;
  if (!Number.isInteger(ms) || ms < 1000 || ms > MAX_TIMEOUT) throw new VerifyInputError(`${what} must be an integer between 1000 and ${MAX_TIMEOUT}`);
  return ms;
}

function syntheticFail(reason: string, evidence: VerifyReport["evidence"]): VerifyResult {
  const note = evidence.state === "unusable" ? ` No usable verify.json: ${evidence.reason}.` : "";
  return { passed: false, tiers: [{ tier: "V1", status: "fail", summary: `${reason}.${note}`.slice(0, 3900) }] };
}

function brief(passed: boolean, reason: string, evidence: VerifyReport["evidence"]): VerifyResult | null {
  if (passed) return null;
  if (evidence.state === "valid" && !evidence.result.passed) return evidence.result;
  return syntheticFail(reason, evidence);
}

async function step<T>(id: string, name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw e instanceof VerifyError ? e : new VerifyInfraError(name, id, e);
  }
}

function describe(stage: VerifyStage, r: MainResult): { outcome: VerifyOutcome; reason: string } {
  if (r.timedOut) return { outcome: "timed_out", reason: `${stage} timed out and was killed` };
  if (r.exitCode === 0) return { outcome: "passed", reason: `${stage} exited 0` };
  const oom = r.oomKilled ? " (out of memory)" : "";
  return { outcome: "failed", reason: `${stage} exited ${r.exitCode}${oom}` };
}

interface Plan {
  install: string[];
  verify: string[];
  writable: string[];
  installMs: number;
  verifyMs: number;
  id: string;
}

function plan(o: VerifyOptions): Plan {
  assertSha(o.sha);
  checkLimits({ ...DEFAULT_LIMITS, ...o.limits });
  return {
    install: commandArgv(o.commands.setupInstall, "setup_install"), verify: commandArgv(o.commands.verify, "verify"),
    writable: normalizeWritablePaths(o.writablePaths), id: assertVerifyId(o.verifyId ?? randomBytes(6).toString("hex")),
    installMs: timeout(o.installTimeoutMs, 15 * MIN, "installTimeoutMs"), verifyMs: timeout(o.verifyTimeoutMs, 30 * MIN, "verifyTimeoutMs"),
  };
}

function report(p: Plan, o: VerifyOptions, started: number, r: Partial<VerifyReport> & Pick<VerifyReport, "outcome" | "stage" | "reason">): VerifyReport {
  const evidence = r.evidence ?? { state: "not_collected" };
  const passed = r.outcome === "passed";
  return {
    passed, sha: o.sha, verifyId: p.id, exitCode: null, oomKilled: false, logTail: "", cleanupFailed: false, vetoed: false, ...r, evidence,
    briefResult: brief(passed, r.reason, evidence), durationMs: Date.now() - started,
  };
}

async function runSteps(ctx: RunCtx, o: VerifyOptions, p: Plan, exported: Export, started: number): Promise<VerifyReport> {
  const id = p.id;
  if (o.stopRunner ?? true) await step(id, "stop-runner", () => quiesceRunner(ctx));
  const { volumes, keeper } = await step(id, "create-volumes", () => createVolumes(ctx, p.writable));
  await step(id, "extract", () => extractTree(ctx, volumes, exported.tar));
  const install = await step(id, "install", () => runInstall(ctx, volumes, p.install, p.installMs));
  const inst = describe("install", install);
  const common = { oomKilled: install.oomKilled, logTail: install.logTail, exitCode: install.exitCode };
  if (inst.outcome !== "passed") return report(p, o, started, { ...common, outcome: inst.outcome, stage: "install", reason: inst.reason });
  const stuck = await step(id, "prepare-writable", () => prepareWritable(ctx, volumes));
  if (stuck !== undefined) return report(p, o, started, { ...common, exitCode: null, outcome: "failed", stage: "install", reason: stuck });
  const main = await step(id, "verify", () => runVerify(ctx, volumes, { argv: p.verify, timeoutMs: p.verifyMs, network: o.verifyNeedsNetwork ?? false }));
  await step(id, "evidence-keeper", () => assertKeeperRunning(ctx, keeper));
  const evidence = await step(id, "read-evidence", () => readEvidence(ctx, volumes.evidence));
  const v = vetoExitZero(describe("verify", main), evidence);
  const agrees = evidence.state === "valid" ? evidence.result.passed === (main.exitCode === 0) : undefined;
  return report(p, o, started, {
    outcome: v.outcome, stage: "verify", reason: v.reason, exitCode: main.exitCode, oomKilled: main.oomKilled, logTail: main.logTail,
    evidence, vetoed: v.vetoed, ...(agrees === undefined ? {} : { evidenceAgrees: agrees }),
  });
}

type Verdict = { outcome: VerifyOutcome; reason: string };

/**
 * Exit 0 passes only with valid evidence that also says passed. The kit's scripts/verify exits 0 only after
 * it wrote and read back a passing verify.json (its header: "a missing verify.json is a failure to the
 * engine"), so an honest run always has both; exit 0 without them means a replaced script or tampering.
 * Evidence can only turn a pass into a fail, never the other way: a non-zero exit stays a fail whatever the file says.
 */
function vetoExitZero(v: Verdict, evidence: Evidence): Verdict & { vetoed: boolean } {
  if (v.outcome !== "passed" || (evidence.state === "valid" && evidence.result.passed)) return { ...v, vetoed: false };
  const why = evidence.state === "unusable" ? evidence.reason : "verify.json says passed is false";
  return { outcome: "failed", reason: `verify exited 0 but ${why}`, vetoed: true };
}

/**
 * Grade a clean export of one head (spec 5.5, 7.4): export exactly `sha` without .git, install in one
 * container (egress allowlist), remove it, empty writable_paths, then run `verify` in a new container with
 * the checkout read-only except writable_paths and no network. The outcome is the exit code of the
 * top-level process of `verify`: only exit 0 can pass, and only with valid evidence that agrees (see vetoExitZero).
 * verify.json is read afterwards through a helper container.
 *
 * Resolves with `passed`, `failed` or `timed_out` (a failure). Rejects with VerifyInfraError when the
 * infrastructure failed (docker, image, container start): that says nothing about the head. Rejects with
 * VerifyInputError / INVALID_SPEC for a bad argument, before anything is created. Everything the run
 * created carries kiln.verify=<verifyId> and the slot labels, and is removed before this returns.
 *
 * Known limits (details in index.ts): the checkout volume has no size quota, and the export tar is held in memory.
 */
export async function verifyHead(o: VerifyOptions): Promise<VerifyReport> {
  const p = plan(o);
  const started = Date.now();
  let exported: Export;
  try {
    exported = await exportTree(o.project, o.sha, o.export);
  } catch (e) {
    if (e instanceof ExportRejectedError) return report(p, o, started, { outcome: "failed", stage: "export", reason: e.message });
    throw e instanceof VerifyError ? e : new VerifyInfraError("export", p.id, e);
  }
  const bin = o.slot.runner.bin;
  const ctx: RunCtx = { id: p.id, slot: o.slot, bin, image: "", limits: o.limits, made: { containers: [], volumes: [] } };
  try {
    ctx.image = o.image ?? (await step(p.id, "image", () => ensureVerifyImage({ bin, labels: o.labels })));
    await step(p.id, "claim-id", () => claimId(ctx));
    const result = await runSteps(ctx, o, p, exported, started);
    return { ...result, cleanupFailed: !(await cleanupCtx(ctx)) };
  } catch (e) {
    const cleaned = await cleanupCtx(ctx);
    if (e instanceof ExportRejectedError) return report(p, o, started, { outcome: "failed", stage: "export", reason: e.message, cleanupFailed: !cleaned });
    if (e instanceof VerifyInfraError) e.cleanupFailed = !cleaned;
    throw e;
  }
}
