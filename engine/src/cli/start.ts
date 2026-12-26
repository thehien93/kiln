import { accessSync, constants, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadProject, resolveLimits } from "../contract/index.ts";
import type { Project } from "../contract/index.ts";
import type { Io } from "../entry.ts";
import { KIT_DIR, loadGuardrailPaths } from "../guardrails/index.ts";
import { EVALUATOR_KEY_NAME, evaluatorProblems } from "../run/evaluator-config.ts";
import { remoteUrlOf } from "../run/runtime.ts";
import { UNSUPPORTED_REPO, hasRootManifest } from "../run/supported-repo.ts";
import { localRepoSource } from "../doctor/sources.ts";
import { MAX_CONCURRENCY, createManagedPool, startupSlots } from "../scheduler/index.ts";
import type { PoolOptions } from "../workspace/index.ts";
import type { FinalizePort } from "../run/finalize.ts";
import type { Runtime, RuntimeOptions } from "../run/runtime.ts";
import { wantsDatabase } from "../run/docker-workspace.ts";
import type { ProjectSlotsLock } from "../scheduler/index.ts";
import { makeRedactor } from "../adapters/agent/index.ts";
import { ownedPool } from "../start/owned-pool.ts";
import type { PoolOwner } from "../start/owned-pool.ts";
import { appLoginProblem } from "../doctor/app-login.ts";
import { APP_LOGIN_ENV, externalsFromEnv } from "../start/externals.ts";
import { dependsOnFile } from "../start/depends.ts";
import { dispatchGates } from "../start/gates.ts";
import { composeParts } from "../start/parts.ts";
import { EngineStartError, startEngine } from "../start/engine.ts";
import type { EngineOptions } from "../start/engine.ts";
import { makeReporter } from "../start/report.ts";
import { installShutdown } from "../start/signals.ts";
import type { SignalHost } from "../start/signals.ts";
import { appEnvOf } from "../start/tokens.ts";
import { Store } from "../store/index.ts";
import { cleanText } from "../state/clean.ts";
import type { RunControl } from "../reconciler/index.ts";
import { runRegistry, taskRunner } from "../start/task-runner.ts";
import type { CliContext } from "./commands.ts";
import type { SlotPool } from "../workspace/index.ts";
import type { Reporter } from "../start/report.ts";

export const START_USAGE = `  start --project <dir> [--home <dir>] [--base <branch>]   One process for a project: intake, scheduler, loop and reconciler, until SIGTERM or SIGINT
      The project holds .kiln/project.yaml. Exit 0 after a clean stop; 1 when it could not start (the message says why)`;

/** What `kiln start` still needs from the parts that build the tick (intake #167, reconciler #168). They get the pieces that only this process has. */
export type StartParts = {
  tick: () => Promise<void>;
  /** Finishes the tasks whose draft PR is not open yet (#169's `finalize`): called after every tick. */
  finalizePass: () => Promise<void>;
  /** The port Finalize of the loop uses for one task: the PR client and the ticket link. */
  finalizeFor: (taskId: string) => FinalizePort;
  /** `recoverEngine` over the project's repos, scanner and token (the project-level part of `openRuntime`): runs once, under the project lock, before slots are touched. */
  recover: (lock: ProjectSlotsLock) => Promise<void>;
};
export type PartsInput = { project: Project; /** The project directory (where the repository is fetched from). */ repo: string; home: string; store: Store; pool: SlotPool; control: RunControl; rep: Reporter; clock: () => Date; env: CliContext["env"]; remoteUrl: string; /** The network of the engine: GitHub and the model. Required: the entry passes the real one, a test passes a fake behind it. */ fetch: typeof fetch; /** The docker binary of the recovery at start (default `docker`). */ dockerBin?: string };
export type BuildParts = (i: PartsInput) => Promise<StartParts>;

/** Test seams of `kiln start`. */
export type StartSeams = { buildParts?: BuildParts; host?: SignalHost; tickMs?: number; stopMs?: number; lockRenewMs?: number; /** The agent of one task, in place of the loop (a test's scripted agent). Default: the real loop. */ run?: (deps: Runtime["deps"], ctx: { signal: AbortSignal }) => Promise<unknown>; /** The docker edge of the pool: make and remove a slot. Default: the real docker functions. */ slotRunner?: Pick<PoolOptions, "create" | "destroy">; /** The docker binary of the slot cleanup at start (default: `docker`). */ dockerBin?: string; /** Extra runtime options of each task (image, labels, plan file, push URL): an acceptance test runs the real loop on a test image. */ runtime?: Partial<RuntimeOptions>; /** Opens the runtime of a task (default `openRuntime`): a test puts its scripted agent CLI into the real loop here. */ open?: (o: RuntimeOptions) => Promise<Runtime>; /** More options of every slot of the pool (labels and image of a test). */ slot?: Partial<PoolOptions["slot"]> };

const KEY_NAME = { claude: "ANTHROPIC_API_KEY", codex: "OPENAI_API_KEY" } as const;

/** Everything `kiln doctor` would refuse that the engine itself needs, one line each. Keys are tested for presence only. */
export function startProblems(project: Project, env: CliContext["env"], remoteUrl: string): string[] {
  const out: string[] = [];
  if (project.agents.implement.runtime === "codex") out.push("agents.implement is codex: `kiln start` does not pass the codex prices yet (use `kiln run --codex-pricing` for now)");
  const key = KEY_NAME[project.agents.implement.runtime];
  if ((env[key] ?? "") === "") out.push(`set ${key}: the ${project.agents.implement.runtime} agent needs a spend-limited model key`);
  out.push(...evaluatorProblems(project, env).filter((p) => p.code !== "evaluator_key_missing" || (env[EVALUATOR_KEY_NAME] ?? "") === "").map((p) => p.message));
  const limit = resolveLimits(project).max_concurrency;
  if (limit > MAX_CONCURRENCY) out.push(`limits.max_concurrency is ${limit}: this engine runs at most ${MAX_CONCURRENCY} tasks at once`);
  if (/^https:\/\/github\.com\//.test(remoteUrl) && appEnvOf(env) === undefined) out.push("the remote is on GitHub: set KILN_GITHUB_APP_ID, KILN_GITHUB_APP_KEY_FILE and KILN_GITHUB_INSTALLATION_ID");
  const keyFile = env["KILN_GITHUB_APP_KEY_FILE"];
  if (keyFile !== undefined && keyFile !== "") {
    try {
      if (!statSync(keyFile).isFile()) out.push("KILN_GITHUB_APP_KEY_FILE is not a file");
      else accessSync(keyFile, constants.R_OK);
    } catch {
      out.push("KILN_GITHUB_APP_KEY_FILE cannot be read: it must be the path of the App's .pem file");
    }
  }
  if (/^https:\/\/github\.com\//.test(remoteUrl)) {
    const login = env[APP_LOGIN_ENV] ?? "";
    if (login === "") out.push(`the remote is on GitHub: set ${APP_LOGIN_ENV} (the login of the App, <slug>[bot])`);
    else {
      const bad = appLoginProblem(login);
      if (bad !== undefined) out.push(bad);
    }
  }
  return out;
}

const buildFromEnv: BuildParts = async (i) => composeParts(i, await externalsFromEnv(i));

/** Slot options of the pool: the mirror of the project and the model key of the implementer (the workspace uses the same). */
function poolFor(store: Store, project: Project, home: string, size: number, rep: Reporter, env: CliContext["env"], redact: (t: string) => string, runner: Pick<PoolOptions, "create" | "destroy"> = {}, more: Partial<PoolOptions["slot"]> = {}): SlotPool {
  const c = (t: string) => cleanText(t, redact, 300);
  const runtime = project.agents.implement.runtime;
  return createManagedPool({
    ...runner, store, projectId: project.id, size,
    slot: {
      mirrorPath: join(home, "projects", project.id, "repos", "mirror.git"), env: { [KEY_NAME[runtime]]: env[KEY_NAME[runtime]] ?? "" },
      allowlist: [runtime === "claude" ? "api.anthropic.com:443" : "api.openai.com:443", "registry.npmjs.org:443"],
      ...(project.workspace?.ports === undefined ? {} : { ports: project.workspace.ports }),
      ...more,
      ...(wantsDatabase(project) ? { database: true } : {}), // a project with a database service: every slot of the pool has its DB container and volume (removed with the slot, by label)
    },
    report: (q) => rep.event("slot.quarantined", c(`slot ${q.slotId} could not be removed (${q.error}): \`kiln slots\` lists it, \`kiln slots clear ${q.slotId}\` clears it`), q.taskId),
  });
}

/** What the options of the engine are made from: the project, the process's seams and the pieces made once per start. */
type Setup = { project: Project; dir: string; home: string; base: string; remoteUrl: string; io: Io; ctx: CliContext; store: Store; redact: (t: string) => string; rep: Reporter; signal: AbortSignal };

function engineOptions(g: Setup): EngineOptions {
  const { project, dir, home, store, rep, redact, ctx, io } = g;
  const seams = ctx.start ?? {};
  const limits = resolveLimits(project);
  const c = (t: string) => cleanText(t, redact, 300);
  const registry = runRegistry();
  const owner: PoolOwner = { lock: undefined };
  const pool = ownedPool(poolFor(store, project, home, Math.min(limits.max_concurrency, MAX_CONCURRENCY), rep, ctx.env, redact, seams.slotRunner, seams.slot), store, owner);
  // Built after the configuration check and the project lock (startEngine asks for it at recovery), never before.
  let built: Promise<StartParts> | undefined;
  const parts = (): Promise<StartParts> => (built ??= (seams.buildParts ?? buildFromEnv)({ project, repo: dir, home, store, pool, control: registry.control, rep, clock: ctx.clock, env: ctx.env, remoteUrl: g.remoteUrl, fetch: ctx.fetch ?? globalThis.fetch, ...(seams.dockerBin === undefined ? {} : { dockerBin: seams.dockerBin }) }));
  return {
    project: project.id, store, signal: g.signal, redact, line: io.stderr,
    checkConfig: async () => startProblems(project, ctx.env, g.remoteUrl),
    recover: async (lock) => { owner.lock = lock; await (await parts()).recover(lock); },
    leftoverSlots: async (lock) => { await startupSlots({ store, projectId: project.id, lock, report: (q) => rep.event("slot.quarantined", c(`slot ${q.slotId}: ${q.error}`)), live: new Set(), ...(seams.dockerBin === undefined ? {} : { bin: seams.dockerBin }), ...(seams.slot?.labels === undefined ? {} : { labels: seams.slot.labels }) }); },
    tick: async () => await (await parts()).tick(), finalizePass: async () => await (await parts()).finalizePass(),
    ...(seams.tickMs === undefined ? {} : { tickMs: seams.tickMs }), ...(seams.stopMs === undefined ? {} : { stopMs: seams.stopMs }), ...(seams.lockRenewMs === undefined ? {} : { lockRenewMs: seams.lockRenewMs }),
    workers: {
      deps: {
        store, dependsOn: dependsOnFile(home, rep), slotAvailable: () => true, limits: { global: MAX_CONCURRENCY, perProject: MAX_CONCURRENCY },
        decideLimits: { maxAttempts: limits.max_attempts, maxInfra: limits.max_infra_retries, maxMergeLaps: limits.max_merge_laps }, redact, leaseMs: 7 * 60_000,
        ...dispatchGates({ store, project: project.id, home, limits, clock: ctx.clock, redact, rep }),
      },
      concurrency: Math.min(limits.max_concurrency, MAX_CONCURRENCY),
      runTask: taskRunner({ store, home, repo: dir, baseBranch: g.base, env: ctx.env, clock: ctx.clock, notify: io.stderr, registry, finalizePort: async (id) => (await parts()).finalizeFor(id), ...(seams.run === undefined ? {} : { run: seams.run }), ...(seams.open === undefined ? {} : { open: seams.open }), ...(seams.runtime === undefined ? {} : { runtime: seams.runtime }) }),
      slots: { pool, alert: (a) => rep.event("slot.quarantined", c(`the slot of ${a.taskId} could not be removed: \`kiln slots\` lists it`), a.taskId) },
    },
  };
}

export async function startCommand(args: string[], io: Io, ctx: CliContext): Promise<number> {
  const { values } = parseArgs({ args, options: { project: { type: "string" }, home: { type: "string" }, base: { type: "string" } } });
  if (values.project === undefined) {
    io.stderr("kiln start: --project <dir> is required\n");
    return 2;
  }
  const dir = resolve(ctx.cwd, values.project);
  const home = values.home ?? ctx.env["KILN_HOME"] ?? join(homedir(), ".kiln");
  const project = loadProject(readFileSync(join(dir, ".kiln", "project.yaml"), "utf8"), { guardrailGlobs: await loadGuardrailPaths(KIT_DIR) });
  const remoteUrl = remoteUrlOf(project, dir);
  const base = values.base ?? project.repo.base_branch;
  if (!(await hasRootManifest((await localRepoSource(dir, base)).source))) {
    io.stderr(`kiln start: ${UNSUPPORTED_REPO}\n`);
    return 1;
  }
  // The configuration is judged before anything is written: a refused start leaves no home directory and no database behind.
  const problems = startProblems(project, ctx.env, remoteUrl);
  if (problems.length > 0) {
    io.stderr(`kiln start: ${problems.join("\n")}\n`);
    return 1;
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const store = Store.open(join(home, "kiln.sqlite"), { clock: ctx.clock });
  const secrets = Object.fromEntries(Object.entries(ctx.env).filter(([k, v]) => v !== undefined && /KEY|TOKEN|SECRET/.test(k)) as [string, string][]);
  const redact = makeRedactor(secrets);
  const ctl = new AbortController();
  const unhook = installShutdown(ctl, ctx.start?.host ?? process, io.stderr);
  try {
    const rep = makeReporter({ store, project: project.id, redact, line: io.stderr });
    const code = await startEngine(engineOptions({ project, dir, home, base, remoteUrl, io, ctx, store, redact, rep, signal: ctl.signal }));
    io.stdout(`kiln: stopped project ${project.id}\n`);
    return code;
  } catch (e) {
    if (e instanceof EngineStartError) {
      io.stderr(`kiln start: ${e.message}\n`);
      return 1;
    }
    throw e;
  } finally {
    unhook();
    store.close();
  }
}
