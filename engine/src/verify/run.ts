import { randomBytes } from "node:crypto";
import { assertSha, hasCommit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { DEFAULT_LIMITS, checkLimits, createRunDatabase } from "../workspace/index.ts";
import type { Limits, Slot } from "../workspace/index.ts";
import { claimId, cleanupCtx, runDatabaseName } from "./docker-run.ts";
import type { MainResult, RunCtx } from "./docker-run.ts";
import { readEvidence } from "./evidence.ts";
import { ExportRejectedError, VerifyError, VerifyInfraError, VerifyInputError } from "./errors.ts";
import { exportTree, exportTreeObject } from "./export.ts";
import type { ExportOptions } from "./export.ts";
import { assertGuardedOutside, planGraderFiles } from "./grader-files.ts";
import type { GraderFiles } from "./grader-files.ts";
import { ensureVerifyImage } from "./image.ts";
import { assertDependencyOutsideWritable, assertVerifyId, commandArgv, normalizeWritablePaths } from "./input.ts";
import { runIntegrity } from "./integrity.ts";
import type { IntegrityPlan } from "./integrity.ts";
import { brief, describe, noteSection, reasonWithNotes, toVerifyError, vetoExitZero } from "./report.ts";
import type { VerifyReport, VerifyStage } from "./report.ts";
import { assertKeeperRunning, createVolumes, extractTree, prepareDependencies, prepareWritable, quiesceRunner, rebuildArgv, runInstall, runRebuild, runVerify } from "./steps.ts";
import type { Volumes } from "./steps.ts";

export type { IntegrityFinding, VerifyOutcome, VerifyReport, VerifyStage } from "./report.ts";

export interface VerifyOptions {
  slot: Slot;
  project: ProjectGit;
  /** Full SHA in engine.git: exactly this commit is exported (the grader tree for the base run, the head for the branch run). */
  sha: string;
  /** From project.yaml `commands`: the command words, never given to a shell. */
  commands: { setupInstall: string; verify: string };
  /** From project.yaml `workspace.writable_paths`. */
  writablePaths: readonly string[];
  /** `workspace.dependency_paths` from the project config at base: not listed by the integrity check, which still requires each to be a real directory. */
  dependencyPaths?: readonly string[];
  /**
   * The packages whose build scripts may run after the install (spec 7.4 step 1). Read it from the project config at
   * base, never from the head's package.json; the project schema has no field for it yet, so the caller supplies it.
   * Default: none. `manager` is `pnpm` or `npm`; names are checked.
   */
  rebuild?: { manager: string; packages: readonly string[] };
  /** Extra guardrail globs from the caller. They only add to the kit's and to `.kiln/guardrail-paths` of the graded commit. */
  projectGuardrails?: readonly string[];
  kitDir?: string;
  /**
   * Give `verify` a fresh database of the slot (createRunDatabase): DATABASE_URL is set, the container joins the slot
   * network, and the database is dropped when the run ends. The slot needs `database: true`. Lock scope: the lock
   * behind createRunDatabase serializes creates and drops inside ONE engine process (db.ts); the engine runs a single
   * process per slot, and nothing here protects two processes that grade in the same slot.
   */
  database?: boolean;
  /** Names the run's resources (label kiln.verify). Default: random. */
  verifyId?: string;
  /** Image tag; default: kiln-verify:<hash>, built when missing. */
  image?: string;
  limits?: Partial<Limits>;
  /** Limits of the helper containers that read the head's tree (integrity, prepare); default: `limits`. An out-of-memory kill of one is a fail of the head. */
  helperLimits?: Partial<Limits>;
  installTimeoutMs?: number;
  rebuildTimeoutMs?: number;
  verifyTimeoutMs?: number;
  /** Does `verify` need the network (through the egress proxy)? Default false: none at all (a database adds the slot network, without proxy variables). */
  verifyNeedsNetwork?: boolean;
  /** Stop the runner container first (spec 7.4). Default true. It stays stopped; the caller starts it again if needed. */
  stopRunner?: boolean;
  export?: ExportOptions;
  /** Extra labels on the image when it is built (tests). */
  labels?: Readonly<Record<string, string>>;
}

const MIN = 60_000;
const MAX_TIMEOUT = 24 * 60 * MIN;

function timeout(v: number | undefined, fallback: number, what: string): number {
  const ms = v ?? fallback;
  if (!Number.isInteger(ms) || ms < 1000 || ms > MAX_TIMEOUT) throw new VerifyInputError(`${what} must be an integer between 1000 and ${MAX_TIMEOUT}`);
  return ms;
}

async function step<T>(id: string, name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw toVerifyError(name, id, e);
  }
}

interface Plan {
  install: string[];
  rebuild: string[] | undefined;
  verify: string[];
  writable: string[];
  dependency: string[];
  installMs: number;
  rebuildMs: number;
  verifyMs: number;
  id: string;
  /** Visible notes of this run (a guardrail name graded as absent): added to the reason and to `notes` of the report. */
  notes: string[];
  /** How many names were graded as absent, of which `notes` holds the first lines. */
  notesTotal: number;
}

function plan(o: VerifyOptions): Plan {
  assertSha(o.sha);
  checkLimits({ ...DEFAULT_LIMITS, ...o.limits });
  const rebuildAll = o.rebuild ? rebuildArgv(o.rebuild.manager, o.rebuild.packages) : undefined;
  const rebuild = rebuildAll && rebuildAll.length > 2 ? rebuildAll : undefined;
  const writable = normalizeWritablePaths(o.writablePaths);
  const dependency = normalizeWritablePaths(o.dependencyPaths ?? []);
  assertDependencyOutsideWritable(dependency, writable);
  return {
    install: commandArgv(o.commands.setupInstall, "setup_install"), verify: commandArgv(o.commands.verify, "verify"), rebuild,
    writable, dependency, notes: [], notesTotal: 0,
    id: assertVerifyId(o.verifyId ?? randomBytes(6).toString("hex")),
    installMs: timeout(o.installTimeoutMs, 15 * MIN, "installTimeoutMs"), rebuildMs: timeout(o.rebuildTimeoutMs, 15 * MIN, "rebuildTimeoutMs"),
    verifyMs: timeout(o.verifyTimeoutMs, 30 * MIN, "verifyTimeoutMs"),
  };
}

function report(p: Plan, o: VerifyOptions, started: number, r: Partial<VerifyReport> & Pick<VerifyReport, "outcome" | "stage" | "reason">): VerifyReport {
  const evidence = r.evidence ?? { state: "not_collected" };
  const passed = r.outcome === "passed";
  const section = noteSection(p.notes, p.notesTotal);
  const reason = reasonWithNotes(r.reason, section);
  const notes = p.notesTotal > p.notes.length ? [...p.notes, `and ${p.notesTotal - p.notes.length} more`] : [...p.notes];
  return {
    passed, sha: o.sha, verifyId: p.id, exitCode: null, oomKilled: false, logTail: "", cleanupFailed: false, vetoed: false, ...r, evidence, reason,
    ...(notes.length === 0 ? {} : { notes }), briefResult: brief(passed, reason, evidence, section), durationMs: Date.now() - started,
  };
}

/** Everything one run needs after the export: the context, the volumes and what the integrity check compares with. */
interface Run {
  ctx: RunCtx;
  o: VerifyOptions;
  p: Plan;
  started: number;
  vols: Volumes;
  integrity: IntegrityPlan;
}

async function checkIntegrity(r: Run, phase: "install" | "verify"): Promise<VerifyReport | undefined> {
  const res = await step(r.p.id, `integrity-${phase}`, () => runIntegrity(r.ctx, r.vols, r.integrity, phase));
  if (res.ok) return undefined;
  const where = phase === "install" ? "after the install" : "after verify";
  return report(r.p, r.o, r.started, {
    outcome: "failed", stage: "integrity", integrity: { phase, problems: res.problems, total: res.total },
    reason: `the integrity check failed ${where}: ${res.total} problem(s), first: ${res.problems[0]}`,
  });
}

/** Spec 7.4 steps (1) to (4): install, rebuild the allowlist, check, empty writable_paths. Returns the fail, or undefined to go on. */
async function prepareCheckout(r: Run): Promise<VerifyReport | undefined> {
  const { ctx, p, o, vols } = r;
  // Step (1): the engine empties every dependency_path before the install, so only the install can put anything there.
  const emptied = await step(p.id, "prepare-dependencies", () => prepareDependencies(ctx, vols, p.dependency));
  if (emptied !== undefined) return report(p, o, r.started, { outcome: "failed", stage: "prepare", reason: emptied });
  const stages: Array<[VerifyStage, () => Promise<MainResult>]> = [["install", () => runInstall(ctx, vols, p.install, p.installMs)]];
  if (p.rebuild) stages.push(["rebuild", () => runRebuild(ctx, vols, p.rebuild!, p.rebuildMs)]);
  for (const [stage, run] of stages) {
    const main = await step(p.id, stage, run);
    const d = describe(stage, main);
    if (d.outcome !== "passed") return report(p, o, r.started, { outcome: d.outcome, stage, reason: d.reason, exitCode: main.exitCode, oomKilled: main.oomKilled, logTail: main.logTail });
  }
  const fail = await checkIntegrity(r, "install");
  if (fail) return fail;
  const stuck = await step(p.id, "prepare-writable", () => prepareWritable(ctx, vols));
  return stuck === undefined ? undefined : report(p, o, r.started, { outcome: "failed", stage: "prepare", reason: stuck });
}

async function gradeVerify(r: Run, keeper: Parameters<typeof assertKeeperRunning>[1]): Promise<VerifyReport> {
  const { ctx, p, o } = r;
  const db = o.database ? await step(p.id, "database", () => createRunDatabase(o.slot, { name: runDatabaseName(p.id) })) : undefined;
  if (db) (ctx.undo ??= []).push(db.drop);
  const main = await step(p.id, "verify", () => runVerify(ctx, r.vols, { argv: p.verify, timeoutMs: p.verifyMs, network: o.verifyNeedsNetwork ?? false, ...(db ? { databaseUrl: db.url } : {}) }));
  await step(p.id, "evidence-keeper", () => assertKeeperRunning(ctx, keeper));
  const evidence = await step(p.id, "read-evidence", () => readEvidence(ctx, r.vols.evidence));
  const v = vetoExitZero(describe("verify", main), evidence);
  const agrees = evidence.state === "valid" ? evidence.result.passed === (main.exitCode === 0) : undefined;
  // Spec 7.4 step (6): the integrity check again, before the exit code is accepted. Only a pass can be turned into a fail.
  const tampered = v.outcome === "passed" ? await checkIntegrity(r, "verify") : undefined;
  if (tampered) return { ...tampered, exitCode: main.exitCode, evidence, logTail: main.logTail, ...(agrees === undefined ? {} : { evidenceAgrees: agrees }) };
  return report(p, o, r.started, {
    outcome: v.outcome, stage: "verify", reason: v.reason, exitCode: main.exitCode, oomKilled: main.oomKilled, logTail: main.logTail,
    evidence, vetoed: v.vetoed, ...(agrees === undefined ? {} : { evidenceAgrees: agrees }),
  });
}

async function runSteps(ctx: RunCtx, o: VerifyOptions, p: Plan, tar: Buffer, files: GraderFiles, started: number): Promise<VerifyReport> {
  if (o.stopRunner ?? true) await step(p.id, "stop-runner", () => quiesceRunner(ctx));
  const { volumes, keeper } = await step(p.id, "create-volumes", () => createVolumes(ctx, p.writable, files.mounts));
  await step(p.id, "extract", () => extractTree(ctx, volumes.checkout, tar));
  if (files.paths.length > 0) await step(p.id, "extract-grader", () => extractTree(ctx, volumes.grader, files.files.tar, "extract-grader"));
  const integrity: IntegrityPlan = { globs: files.globs, expected: new Set(files.paths), linkTargets: files.linkTargets, sealedDirs: files.sealedDirs, guardedLinks: files.guardedLinks, absent: new Set(files.absent.keys()), dependencyPaths: p.dependency, writablePaths: p.writable };
  const r: Run = { ctx, o, p, started, vols: volumes, integrity };
  return (await prepareCheckout(r)) ?? (await gradeVerify(r, keeper));
}

/**
 * Grade one commit (spec 5.5, 7.4), the whole sequence: export exactly `sha` without .git; export its guardrail
 * files and manifests apart (`/grader`); (1) empty every dependency_path, then install from the lockfile without lifecycle scripts or pnpmfile, then
 * build only the allowlisted packages; (2) every process of the install is dead; (3) a helper container lists the
 * checkout with lstat and compares every /grader file byte for byte, skipping dependency_paths; (4) empty
 * writable_paths; (5) run `verify` in a new container: checkout read-only except writable_paths, each guardrail
 * file bind-mounted read-only from /grader, a fresh database when asked; (6) the integrity check again before the
 * exit code is accepted. The outcome is the exit code of the top-level process of `verify`: only exit 0 can pass,
 * and only with valid evidence that agrees (vetoExitZero) and an intact checkout. verify.json is read afterwards
 * through a helper container.
 *
 * A failed install or rebuild is a `failed` result at that stage whatever the cause (a 404 from the registry, a full disk,
 * a flaky network): this module never classifies by message (spec 4.4, L11). Whether it was infrastructure is decided by the
 * caller, which re-runs the same command on base and counts that against `setup_infra_retries`, not `max_infra_retries`.
 *
 * Resolves with `passed`, `failed` or `timed_out` (a failure; `stage` tells where). Rejects with VerifyInfraError
 * when the infrastructure failed (docker, image, database, helper): that says nothing about the head. Rejects
 * with VerifyInputError for a bad argument (config), before anything is created. Everything the run created
 * carries kiln.verify=<verifyId> and the slot labels, and is removed before this returns.
 *
 * Known limits (details in index.ts): the checkout volume has no size quota, and the export tar is held in memory.
 */
export async function verifyHead(o: VerifyOptions): Promise<VerifyReport> {
  const p = plan(o);
  const started = Date.now();
  let exported: Awaited<ReturnType<typeof exportTree>>;
  let files: GraderFiles;
  try {
    if (!(await hasCommit(o.project.engineGit, o.sha))) throw new VerifyInputError(`commit ${o.sha} is not in engine.git`);
    files = await planGraderFiles({ project: o.project, sha: o.sha, ...(o.projectGuardrails ? { projectGuardrails: o.projectGuardrails } : {}), ...(o.kitDir ? { kitDir: o.kitDir } : {}), ...(o.export ? { export: o.export } : {}) });
    p.notes.push(...files.notes);
    p.notesTotal = files.absent.size;
    exported = files.checkoutTree === undefined ? await exportTree(o.project, o.sha, o.export) : await exportTreeObject(o.project, files.checkoutTree, o.export);
    const named = [...files.paths, ...files.guardedLinks.keys(), ...files.absent.keys()];
    assertGuardedOutside(named, p.writable, "writable path");
    assertGuardedOutside(named, p.dependency, "dependency path");
    for (const [link, via] of files.chains) {
      assertGuardedOutside(via, p.writable, "writable path", `the guardrail symlink ${JSON.stringify(link.slice(0, 100))} is bound through a path inside`);
      assertGuardedOutside(via, p.dependency, "dependency path", `the guardrail symlink ${JSON.stringify(link.slice(0, 100))} is bound through a path inside`);
    }
  } catch (e) {
    const err = toVerifyError("export", p.id, e);
    if (err instanceof ExportRejectedError) return report(p, o, started, { outcome: "failed", stage: "export", reason: err.message });
    throw err;
  }
  const bin = o.slot.runner.bin;
  const ctx: RunCtx = { id: p.id, slot: o.slot, bin, image: "", limits: o.limits, ...(o.helperLimits ? { helperLimits: o.helperLimits } : {}), made: { containers: [], volumes: [] } };
  try {
    ctx.image = o.image ?? (await step(p.id, "image", () => ensureVerifyImage({ bin, labels: o.labels })));
    await step(p.id, "claim-id", () => claimId(ctx));
    const result = await runSteps(ctx, o, p, exported.tar, files, started);
    return { ...result, cleanupFailed: !(await cleanupCtx(ctx)) };
  } catch (e) {
    const cleaned = await cleanupCtx(ctx);
    if (e instanceof ExportRejectedError) return report(p, o, started, { outcome: "failed", stage: "export", reason: e.message, cleanupFailed: !cleaned });
    if (e instanceof VerifyInfraError) e.cleanupFailed = !cleaned;
    throw e instanceof VerifyError ? e : toVerifyError("verify", p.id, e);
  }
}
