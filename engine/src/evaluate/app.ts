import { BASE_ENV, TMPFS, USER, VerifyInfraError, VerifyInputError, commandArgv, execArgv, gradedMounts, prepareHead, runDatabaseName } from "../verify/index.ts";
import type { VerifyReport } from "../verify/index.ts";
import { DOCKER_CALL_MS, logTail, makeContainer, removeContainer, runMain } from "../verify/docker-run.ts";
import type { RunCtx } from "../verify/docker-run.ts";
import type { ProjectGit } from "../git/index.ts";
import { DB_ALIAS, createRunDatabase, gradingEnv, proxyEnv, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, Limits, Slot } from "../workspace/index.ts";
import { checkTimeoutMs, docker, runDocker } from "../workspace/docker-cli.ts";
import { sanitize } from "../context/fence.ts";
import { EVAL_APP_ALIAS } from "./config.ts";
import { EvaluateFailure, withCleanup } from "./errors.ts";
import { waitHealthy } from "./app-health.ts";
import type { HealthProbe } from "./app-health.ts";

/**
 * Where the app of the head stopped, in the order of spec 7.4: the export of the commit, the engine's own emptying of the
 * dependency and writable paths, the install, the rebuild of the allowlist, the integrity check, `setup-generate`, `start`,
 * `healthcheck`.
 */
export type AppStage = "export" | "prepare" | "install" | "rebuild" | "integrity" | "generate" | "start" | "healthcheck";

/** What the engine needs to start the app of one head: all of it comes from the project config AT BASE, never from the head. */
export type AppPlan = {
  /** From project.yaml `commands`: command words, never given to a shell. All four are needed to grade the app. */
  commands: { setupInstall: string; setupGenerate: string; start: string; healthcheck: string };
  /** `workspace.writable_paths` and `workspace.dependency_paths`. */
  writablePaths: readonly string[];
  dependencyPaths?: readonly string[];
  /** The packages whose build scripts may run after the install (the same field as `VerifyOptions.rebuild`). */
  rebuild?: { manager: string; packages: readonly string[] };
  projectGuardrails?: readonly string[];
  /** The verify image of the grading containers; default: `ensureVerifyImage`. Tests give their own. */
  image?: string;
  /** Create the run database of the slot and give the app its DATABASE_URL. The slot needs `database: true`. Default false. */
  database?: boolean;
  /** Limits of the install, the generate step and the app container. */
  limits?: Partial<Limits>;
  installTimeoutMs?: number;
  rebuildTimeoutMs?: number;
  /** `setup-generate`. Default 10 minutes. */
  generateTimeoutMs?: number;
  /** How long `healthcheck` may keep failing after `start` before the app is called not started. Default 2 minutes. */
  healthTimeoutMs?: number;
};

export type AppStartOptions = AppPlan & {
  slot: Slot;
  project: ProjectGit;
  /** The exact commit of the head, in engine.git. */
  sha: string;
  verifyId?: string;
};

/** The app of a head did not start. Data, not an exception: whether it was the head, the setup or the machine is decided by the caller (spec 4.4 "Setup fail"), never by this text. */
export type AppFailure = {
  stage: AppStage;
  outcome: "failed" | "timed_out";
  /** Engine text. */
  reason: string;
  /** Last lines of the output of the failed step: untrusted, for a person. */
  logTail: string;
  verifyId: string;
  /** True when something the start created is still there (the slot's destroy sweep removes it by label). */
  cleanupFailed: boolean;
};

/** A running app. `stop` removes everything the start created (containers, volumes, the run database) and says whether it all went. */
export type AppHandle = {
  /** `http://kiln-app:<port>` on the slot network. */
  origin: string;
  verifyId: string;
  /** How many times `healthcheck` ran before it passed. */
  healthchecks: number;
  stop: () => Promise<boolean>;
};

export type AppResult = { ok: true; app: AppHandle } | { ok: false; failure: AppFailure };

const MIN = 60_000;
/** The time limits of the app sequence when the caller gives none. */
export const APP_DEFAULT_MS = { generate: 10 * MIN, health: 2 * MIN } as const;
const HEALTH_TRY_MS = 15_000;
/** The healthcheck is bounded inside the container too: a `docker exec` that timed out on the host would leave its process in the app container. */
const HEALTH_IN_CONTAINER_S = 10;

export type AppTiming = Pick<HealthProbe, "now" | "sleep">;
const REAL_TIME: AppTiming = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** Verify stages that `prepareHead` can end at are all app stages, `verify` excepted (it never runs here). */
const PREPARE_STAGES = new Set<string>(["export", "prepare", "install", "rebuild", "integrity"]);

function failureOf(r: VerifyReport): AppFailure {
  if (!PREPARE_STAGES.has(r.stage)) throw new Error(`prepareHead ended at stage ${r.stage}, which it never runs`);
  return { stage: r.stage as AppStage, outcome: r.outcome === "timed_out" ? "timed_out" : "failed", reason: r.reason, logTail: r.logTail, verifyId: r.verifyId, cleanupFailed: r.cleanupFailed };
}

/** An error of the verify layer is not a verdict and not a failed app: a bad argument is for a person, the rest is the machine. */
function asEvaluateFailure(e: unknown): unknown {
  if (e instanceof VerifyInputError) return new EvaluateFailure("app_not_configured", e.message, undefined, e.cleanupFailed);
  if (e instanceof VerifyInfraError) return new EvaluateFailure("docker_failed", e.message, undefined, e.cleanupFailed);
  return e;
}

function appPort(o: Pick<AppStartOptions, "slot">): number {
  const port = o.slot.graderPorts["app"];
  if (port === undefined) throw new EvaluateFailure("app_not_configured", `slot ${o.slot.key} has no "app" port: the project declares no workspace.ports.app`);
  return port;
}

function words(command: string, what: string): string[] {
  try {
    return commandArgv(command, what);
  } catch (e) {
    throw asEvaluateFailure(e);
  }
}

/**
 * Spec 7.4: the app for the evaluator runs in a disposable grading container. The head is exported without `.git` and installed
 * as in `verifyHead` (steps 1 to 4: `prepareHead`); then, in containers whose checkout is read-only except `writable_paths` with the
 * guardrail files from `/grader` and a fresh database, the engine runs `setup-generate` to its end, then `start` as the top-level
 * process of the app container, then `healthcheck` until it passes. The container carries the alias `kiln-app` on the slot network.
 *
 * `start` must stay in the foreground: when it ends before `healthcheck` passes, the app did not start (stage `start`).
 * A failure of the head or of its setup comes back as data (`ok: false`); the caller decides who caused it by re-running the same
 * sequence on base (spec 4.4), never from this text. Everything this created is gone when it returns `ok: false` or throws; on
 * success the caller calls `stop` when the evaluator is done.
 */
export async function startEvalApp(o: AppStartOptions, time: AppTiming = REAL_TIME): Promise<AppResult> {
  const r = await startRaw(o, time);
  return r.ok ? r : { ok: false, failure: { ...r.failure, reason: sanitize(r.failure.reason), logTail: sanitize(r.failure.logTail) } };
}

/** The port of the evaluator's lane and the three command lines, or `app_not_configured`. No docker is called: `evaluateHead` runs this before it touches anything. */
export function appConfig(o: Pick<AppStartOptions, "slot" | "commands">): { port: number; argv: { generate: string[]; start: string[]; health: string[] } } {
  return {
    port: appPort(o),
    argv: { generate: words(o.commands.setupGenerate, "setup_generate"), start: words(o.commands.start, "start"), health: words(o.commands.healthcheck, "healthcheck") },
  };
}

async function startRaw(o: AppStartOptions, time: AppTiming): Promise<AppResult> {
  // Before anything exists: no volume, network or container is made for a limit that docker would refuse in the middle.
  const generateMs = checkTimeoutMs(o.generateTimeoutMs ?? APP_DEFAULT_MS.generate, "generateTimeoutMs");
  const { port, argv } = appConfig(o);
  const prepared = await prepareHead({
    slot: o.slot, project: o.project, sha: o.sha, commands: { setupInstall: o.commands.setupInstall }, writablePaths: o.writablePaths,
    ...(o.dependencyPaths ? { dependencyPaths: o.dependencyPaths } : {}), ...(o.rebuild ? { rebuild: o.rebuild } : {}),
    ...(o.projectGuardrails ? { projectGuardrails: o.projectGuardrails } : {}), ...(o.limits ? { limits: o.limits } : {}),
    ...(o.installTimeoutMs ? { installTimeoutMs: o.installTimeoutMs } : {}), ...(o.rebuildTimeoutMs ? { rebuildTimeoutMs: o.rebuildTimeoutMs } : {}),
    ...(o.image ? { image: o.image } : {}), ...(o.verifyId ? { verifyId: o.verifyId } : {}),
  }).catch((e: unknown) => { throw asEvaluateFailure(e); });
  if (!("cleanup" in prepared)) return { ok: false, failure: failureOf(prepared) };
  const { ctx, vols } = prepared;
  try {
    const env = await appEnv(o, ctx, port);
    const spec = { network: o.slot.network, user: USER, workdir: "/checkout", tmpfs: TMPFS, mounts: gradedMounts(vols), env };
    const generate = await runMain(ctx, await makeContainer(ctx, "generate", { ...spec, command: execArgv(argv.generate) }), generateMs);
    if (generate.timedOut || generate.exitCode !== 0) {
      const cleanupFailed = !(await prepared.cleanup());
      return { ok: false, failure: { stage: "generate", outcome: generate.timedOut ? "timed_out" : "failed", reason: generate.timedOut ? "setup-generate did not finish in time" : `setup-generate exited ${generate.exitCode}${generate.oomKilled ? " (out of memory)" : ""}`, logTail: generate.logTail, verifyId: ctx.id, cleanupFailed } };
    }
    const app = await makeContainer(ctx, "app", { ...spec, networkAlias: EVAL_APP_ALIAS, command: execArgv(argv.start) });
    await startContainer(app);
    return await finishStart(o, prepared, app, argv.health, port, time);
  } catch (e) {
    const cleaned = await prepared.cleanup();
    throw withCleanup(e instanceof EvaluateFailure ? e : new EvaluateFailure("docker_failed", `the app container failed: ${e instanceof Error ? e.message : String(e)}`), !cleaned);
  }
}

async function appEnv(o: AppStartOptions, ctx: RunCtx, port: number): Promise<Record<string, string>> {
  if (o.database !== true) return { ...BASE_ENV, ...proxyEnv([DB_ALIAS, EVAL_APP_ALIAS]), PORT: String(port) };
  const db = await createRunDatabase(o.slot, { name: runDatabaseName(ctx.id) });
  (ctx.undo ??= []).push(db.drop);
  return { ...BASE_ENV, ...gradingEnv(o.slot, db), PORT: String(port) };
}

async function finishStart(o: AppStartOptions, prepared: { ctx: RunCtx; cleanup: () => Promise<boolean> }, app: ContainerHandle, health: string[], port: number, time: AppTiming): Promise<AppResult> {
  const { ctx } = prepared;
  const probe: HealthProbe = {
    ...time,
    running: async () => (await docker(["inspect", "--format", "{{.State.Running}}", app.name], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS })) === "true",
    check: async () => {
      const r = await runDocker(["exec", app.name, "timeout", "-k", "2", String(HEALTH_IN_CONTAINER_S), ...health], { bin: ctx.bin, timeoutMs: HEALTH_TRY_MS, maxOutputBytes: 64 * 1024 });
      return !r.timedOut && r.exitCode === 0;
    },
  };
  const res = await waitHealthy(probe, o.healthTimeoutMs ?? APP_DEFAULT_MS.health);
  if (res.state === "healthy") return { ok: true, app: { origin: `http://${EVAL_APP_ALIAS}:${port}`, verifyId: ctx.id, healthchecks: res.checks, stop: prepared.cleanup } };
  const tail = await logTail(ctx, app);
  await removeContainer(ctx, app).catch(() => undefined);
  const cleanupFailed = !(await prepared.cleanup());
  const ended = res.state === "ended";
  return { ok: false, failure: { stage: ended ? "start" : "healthcheck", outcome: ended ? "failed" : "timed_out", logTail: tail, verifyId: ctx.id, cleanupFailed,
    reason: ended ? `start ended before healthcheck passed (${res.checks} checks)` : `healthcheck did not pass within ${o.healthTimeoutMs ?? APP_DEFAULT_MS.health} ms (${res.checks} checks)` } };
}
