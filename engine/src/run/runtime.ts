import { mkdirSync, readFileSync } from "node:fs";
import type { PoolOptions, Slot, SlotPool } from "../workspace/index.ts";
import type { RecoverContext } from "../checkpoint/index.ts";
import { fencedStore, lockedWrite } from "./fenced-store.ts";
import { keepLocks } from "./lock-keeper.ts";
import type { WriteFn } from "./fenced-store.ts";
import { cleanPlain, redactorOf } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClaudeRunner, createCodexRunner } from "../adapters/agent/index.ts";
import type { AgentRunner, CodexPricing, ExecFn } from "../adapters/agent/index.ts";
import { writeBudgetSnapshot } from "../budget/index.ts";
import { recoverCrashed } from "./recovery.ts";
import { loadProject, loadTask, resolveLimits, schemaPath } from "../contract/index.ts";
import type { Project } from "../contract/index.ts";
import { DEFAULT_STEPS_PER_RUN, dirReader, gitBaseReader } from "../context/index.ts";
import { initDossier } from "../dossier/index.ts";
import { createProjectRepos, fetchBase, taskBranch } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { KIT_DIR, loadGuardrailPaths } from "../guardrails/index.ts";
import { createTokenProvider } from "../publish/index.ts";
import type { TokenProvider } from "../publish/index.ts";
import { createManagedPool, lockProjectSlots, startupSlots, unlockProjectSlots } from "../scheduler/index.ts";
import type { ProjectSlotsLock } from "../scheduler/index.ts";
import { Store, StoreError } from "../store/index.ts";
import type { TaskLock } from "../store/index.ts";
import { sweepQuarantine } from "../transfer/index.ts";
import { sweepStaleGraderRefs } from "./grader-sweep.ts";
import { dockerWorkspace } from "./docker-workspace.ts";
import { evaluatorProblems, EVALUATOR_KEY_NAME } from "./evaluator-config.ts";
import { createEvaluatorPort } from "./evaluator-port.ts";
import type { EvaluatorPortOptions } from "./evaluator-port.ts";
import { assertNotQuarantined } from "./slot-quarantine.ts";
import { verifyHeadSetupRunner } from "../recovery/index.ts";
import type { SetupRunner } from "../recovery/index.ts";
import { appSetupRunner } from "../evaluate/app-setup-runner.ts";
import { gradingBase, poolRunner, portsOf, wantsDatabase } from "./docker-workspace.ts";
import type { DockerWorkspaceOptions } from "./docker-workspace.ts";
import { freezePlan } from "./plan.ts";
import { activeSwitch } from "./switches.ts";
import type { RunConfig, RunDeps } from "./types.ts";

export type RuntimeOptions = {
  taskFile: string;
  /** Where the product repo is fetched from: a path or an https URL. */
  repo: string;
  baseBranch: string;
  home: string;
  planFile?: string;
  /** Names and values the engine may read (the model key, GitHub App settings). Never the whole process env. */
  env: Readonly<Record<string, string | undefined>>;
  allow?: readonly string[];
  codexPricing?: CodexPricing;
  slotId?: string;
  /** The index of the slot in the scheduler's pool (ports and names derive from it); `kiln run` uses 0. */
  slotIndex?: number;
  /** Test seam: how often `kiln run` renews its project and task locks (default a third of their life). */
  lockRenewMs?: number;
  /** Test seam: where branches are pushed, in place of the project's `repo.remote` (an acceptance test pushes to a local bare repository). */
  pushUrl?: string;
  labels?: Readonly<Record<string, string>>;
  image?: string;
  verifyImage?: string;
  kitDir?: string;
  clock?: () => Date;
  /** Where a person is told something that needs them (a slot in quarantine). Default: stderr. */
  notify?: (line: CleanText) => void;
  /** Scheduler: the fenced write of its lease (`RunContext.write`). Default: the lock of the task, taken here and released by `close`. */
  write?: WriteFn;
  /** The scheduler's own handle: `write` runs a transaction on it, so the loop must write on the same connection (a second one is BUSY inside that transaction). Borrowed: `close` leaves it open. */
  store?: Store;
  /** The slot of the scheduler's pool (`RunContext.slot`): used as it is, never made or destroyed here. Absent: `kiln run` makes its own. */
  slot?: Slot;
  /** Test seam: how `kiln run`'s own pool makes and removes a slot (default: the real docker functions). */
  slotRunner?: Pick<PoolOptions, "create" | "destroy">;
  /** Test seam: the docker slot functions of the start-up recovery (default: the real ones). */
  recoverSlots?: RecoverContext["slots"];
  /** Test seam: the docker-backed functions of the evaluator. */
  evaluatorApi?: EvaluatorPortOptions["api"];
  /** Test seam: the docker-backed functions of the workspace and of the two setup runners (default: the real ones). */
  runApi?: { workspace?: DockerWorkspaceOptions["api"]; setupVerify?: Parameters<typeof verifyHeadSetupRunner>[2]; startApp?: Parameters<typeof appSetupRunner>[1] };
  /** Test seam: a fake evaluator CLI in the real eval container. */
  evaluatorForTests?: EvaluatorPortOptions["forTests"];
};

export type Runtime = { deps: RunDeps; close(): void };

const KEY_NAME = { claude: "ANTHROPIC_API_KEY", codex: "OPENAI_API_KEY" } as const;
const API_HOST = { claude: "api.anthropic.com:443", codex: "api.openai.com:443" } as const;

/** Where branches are pushed: the project's `repo.remote` as a URL, else the place the repo was fetched from. */
export function remoteUrlOf(project: Project, repo: string): string {
  const r = project.repo.remote;
  if (r === undefined) return repo;
  if (r.startsWith("/") || r.startsWith("file://") || r.startsWith("https://")) return r;
  if (/^github\.com\/[\w.-]+\/[\w.-]+$/.test(r)) return `https://${r.replace(/\.git$/, "")}.git`;
  throw new Error(`repo.remote ${JSON.stringify(r.slice(0, 80))} is not a path, an https URL or github.com/<owner>/<name>`);
}

function tokenProviderFor(env: RuntimeOptions["env"], remote: string, clock: () => Date): TokenProvider | undefined {
  const [appId, keyFile, installationId] = [env["KILN_GITHUB_APP_ID"], env["KILN_GITHUB_APP_KEY_FILE"], env["KILN_GITHUB_INSTALLATION_ID"]];
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote);
  if (m === null) return undefined;
  if (appId === undefined || keyFile === undefined || installationId === undefined) {
    throw new Error("the remote is on GitHub: set KILN_GITHUB_APP_ID, KILN_GITHUB_APP_KEY_FILE and KILN_GITHUB_INSTALLATION_ID");
  }
  return createTokenProvider({ appId, installationId, privateKey: readFileSync(keyFile, "utf8"), repository: m[1]!, clock });
}

function agentFactory(project: Project, pricing: CodexPricing | undefined): (exec: ExecFn) => AgentRunner {
  const spec = project.agents.implement;
  if (spec.runtime === "claude") return (exec) => createClaudeRunner({ exec });
  // The container is the sandbox for Codex (spec 7.2); without prices its spend is bounded by the timeout only.
  return (exec) => createCodexRunner({ exec, sandbox: "danger-full-access", budget: pricing === undefined ? { kind: "unenforced" } : { kind: "usage-pricing", pricing } });
}

async function config(o: RuntimeOptions, baseSha: string, reader: Awaited<ReturnType<typeof gitBaseReader>>, taskYaml: string): Promise<RunConfig> {
  const task = loadTask(taskYaml);
  const text = await reader(".kiln/project.yaml");
  if (text === undefined) throw new Error(`.kiln/project.yaml does not exist at ${o.baseBranch} (${baseSha.slice(0, 8)})`);
  const project = loadProject(text, { guardrailGlobs: await loadGuardrailPaths(o.kitDir ?? KIT_DIR) });
  if (project.repo.base_branch !== o.baseBranch) throw new Error(`project.yaml says base_branch ${project.repo.base_branch}, the run was given ${o.baseBranch}`);
  if (!task.task_id.startsWith(`${project.id}#`)) throw new Error(`task_id ${task.task_id} must start with the project id and #: ${project.id}#`);
  return { project, task, limits: resolveLimits(project), baseSha, ref: `refs/heads/${taskBranch(task.task_id)}`, remoteUrl: o.pushUrl ?? remoteUrlOf(project, o.repo), stepsPerRun: DEFAULT_STEPS_PER_RUN, kitDir: o.kitDir ?? KIT_DIR };
}

/** Repos, base SHA, and the project and task read at it. */
async function load(o: RuntimeOptions) {
  mkdirSync(o.home, { recursive: true, mode: 0o700 });
  const taskYaml = readFileSync(o.taskFile, "utf8");
  const projectId = loadTask(taskYaml).task_id.split("#")[0]!;
  const git = await createProjectRepos(join(o.home, "projects", projectId, "repos"));
  const baseSha = await fetchBase(git, { url: o.repo, base: o.baseBranch });
  const baseReader = await gitBaseReader(git.engineGit, baseSha);
  return { git, baseSha, baseReader, taskYaml, cfg: await config(o, baseSha, baseReader, taskYaml) };
}

/** The scanner is Kiln's own copy in `kit/`, never a file of the product repo; its allow list is read at base. */
export async function scannerFor(kitDir: string, baseReader: Awaited<ReturnType<typeof gitBaseReader>>): Promise<RunDeps["scanner"]> {
  const raw = await baseReader(".kiln/secret-allow.json");
  const allow = raw === undefined ? [] : (JSON.parse(raw) as { allow?: unknown }).allow ?? [];
  return { modulePath: join(kitDir, "templates/.kiln/lib/secret-scan.mjs"), exportName: "scanText", allow };
}

/**
 * `kiln run` has no scheduler, but its slot comes from the same kind of pool (a pool of one under the project lock it holds): same
 * names, same quarantine, same clean-up of leftovers before the first slot, same removal at the end. Never made before the workspace needs it.
 */
function ownPool(i: { slotId: string; store: Store; project: ProjectSlotsLock | undefined; cfg: RunConfig; git: ProjectGit; allowlist: readonly string[]; o: RuntimeOptions }): { pool: SlotPool; beforePool: () => Promise<unknown> } {
  const { cfg, store } = i;
  const say = i.o.notify ?? ((line: CleanText) => void process.stderr.write(line));
  const report = (q: { slotId: string; error: string }): void => say(cleanPlain(`slot ${q.slotId} could not be removed (${q.error}): \`kiln slots\` lists it, \`kiln slots clear ${q.slotId}\` clears it\n`, 400));
  const ports = portsOf(cfg.project);
  const pool = createManagedPool({
    ...(i.o.slotRunner ?? poolRunner(i.o.runApi?.workspace)), store, projectId: cfg.project.id, size: 1, report, slotName: () => i.slotId,
    slot: { mirrorPath: i.git.mirrorGit, env: {}, allowlist: i.allowlist, ...(i.o.labels === undefined ? {} : { labels: i.o.labels }), ...(i.o.image === undefined ? {} : { image: i.o.image }), ...(Object.keys(ports).length === 0 ? {} : { ports }), ...(wantsDatabase(cfg.project) ? { database: true } : {}) },
  });
  const lock = i.project;
  return { pool, beforePool: async () => { if (lock !== undefined) await startupSlots({ store, projectId: cfg.project.id, lock, report: (q) => report(q), live: new Set(), ...(i.o.labels === undefined ? {} : { labels: i.o.labels }) }); } };
}

/** Everything `runTask` needs, made from the command line: repos, base SHA, project and task, dossier, store, slot port. */
export async function openRuntime(o: RuntimeOptions): Promise<Runtime> {
  if ((o.store === undefined) !== (o.write === undefined)) throw new Error("openRuntime: `store` and `write` go together: the fence of a scheduler runs on its own handle");
  const clock = o.clock ?? (() => new Date());
  const kitDir = o.kitDir ?? KIT_DIR;
  const { git, baseSha, baseReader, cfg, taskYaml } = await load(o);
  const { dossier } = initDossier(o.home, cfg.project.id, taskYaml);
  writeBudgetSnapshot(o.home, cfg.project.id, cfg.limits);
  if (o.planFile !== undefined) {
    const r = freezePlan(dossier, cfg.task, readFileSync(o.planFile), cfg.limits, cfg.stepsPerRun);
    if (!r.ok) throw new Error(`the plan was refused: ${r.rejections.map((x) => x.message).join(" ")}`);
  }
  // Before any paid call: a task cannot be accepted without an evaluator, so nothing is spent on one that cannot finish.
  const problems = evaluatorProblems(cfg.project, o.env);
  if (problems.length > 0) throw new Error(problems.map((p) => p.message).join("; "));
  const runtime = cfg.project.agents.implement.runtime;
  // One runner, one HOME and one key serve both stages: the planner may use another model, not another runtime.
  if (cfg.project.agents.plan !== undefined && cfg.project.agents.plan.runtime !== runtime) {
    throw new Error(`agents.plan runtime ${cfg.project.agents.plan.runtime} differs from agents.implement ${runtime}: week 1 runs both on one runtime`);
  }
  const key = o.env[KEY_NAME[runtime]];
  if (key === undefined || key === "") throw new Error(`set ${KEY_NAME[runtime]}: the ${runtime} agent needs a spend-limited model key`);
  // Codex has no budget flag. task_budget_usd is a hard control (spec 7.2), so without prices to compute the cost from tokens, refuse.
  if (runtime === "codex" && o.codexPricing === undefined) {
    throw new Error("the codex agent cannot be limited by --max-budget-usd, and task_budget_usd needs a cost: pass --codex-pricing <file> (inputPerMTok, cachedInputPerMTok, outputPerMTok)");
  }
  const tmpDir = join(o.home, "tmp");
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const rawStore = o.store ?? Store.open(join(o.home, "kiln.sqlite"), { clock });
  // `kiln run` has no scheduler: it holds the lock `run:<task>` and every write checks it. NOT the lock `<task>`: a push and a crash recovery take that one themselves, and it is not reentrant. A scheduler passes its own `write` (the lease).
  // The project lock is shared with `kiln start`: only one of them works on a project at a time, and the second says who holds it.
  let lock: TaskLock | undefined;
  let projectLock: ProjectSlotsLock | undefined;
  if (o.write === undefined) {
    try {
      projectLock = lockProjectSlots(rawStore, cfg.project.id);
    } catch (e) {
      rawStore.close();
      if (!(e instanceof StoreError) || e.code !== "LOCK_HELD") throw e;
      const d: unknown = e.details;
      const show = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).replace(/[^\w.:-]/g, "?").slice(0, 80) : "unknown");
      const pid = typeof d === "object" && d !== null && "pid" in d ? show(d.pid) : "unknown";
      const host = typeof d === "object" && d !== null && "host" in d ? show(d.host) : "unknown";
      throw new Error(`project ${cfg.project.id} is already run by another engine or \`kiln run\` (pid ${pid} on ${host}): stop it first`, { cause: e });
    }
    try {
      lock = rawStore.acquireTaskLock(`run:${cfg.task.task_id}`);
    } catch (e) {
      unlockProjectSlots(rawStore, projectLock);
      rawStore.close();
      throw e;
    }
  }
  // A run that lost the project lock stops: no more writes (LOCK_LOST) and no more spawns (a switch that pauses the loop).
  let lostLock: StoreError | undefined;
  const stopKeeping = lock === undefined || projectLock === undefined ? () => undefined : keepLocks({ store: rawStore, locks: [projectLock.lock, lock], ...(o.lockRenewMs === undefined ? {} : { everyMs: o.lockRenewMs }), onLost: (e) => { lostLock = e; } });
  const write: WriteFn | undefined = lock === undefined ? o.write : (fn) => {
    if (lostLock !== undefined) throw lostLock;
    return lockedWrite(rawStore, lock)(fn);
  };
  const store = fencedStore(rawStore, write!);
  // Every path that leaves without a runtime (an error below, or `close`) stops the renewal and frees both locks.
  const release = (): void => {
    stopKeeping();
    if (lock !== undefined) rawStore.releaseTaskLock(lock);
    if (projectLock !== undefined) unlockProjectSlots(rawStore, projectLock);
    if (o.store === undefined) rawStore.close();
  };
  try {
    const tokenProvider = tokenProviderFor(o.env, cfg.remoteUrl, clock);
    const scanner = await scannerFor(kitDir, baseReader);
    const own = o.slot === undefined && o.write === undefined ? ownPool({ slotId: o.slotId ?? "s1", store: rawStore, project: projectLock, cfg, git, allowlist: [API_HOST[runtime], "registry.npmjs.org:443", ...(o.allow ?? [])], o }) : undefined;
    const workspace = dockerWorkspace({
      ...(own === undefined ? {} : own),
      cfg, git, store, tmpDir, clock, baseReader, slotId: o.slot?.slotId ?? o.slotId ?? "s1", slotIndex: o.slotIndex ?? 0, slotEnv: {}, ports: portsOf(cfg.project), allowlist: [API_HOST[runtime], "registry.npmjs.org:443", ...(o.allow ?? [])],
      beforeCreate: () => assertNotQuarantined(store, cfg.project.id, o.slot?.slotId ?? o.slotId ?? "s1"),
      ...(o.slot === undefined ? {} : { slot: o.slot }), ...(o.runApi?.workspace === undefined ? {} : { api: o.runApi.workspace }),
      ...(o.labels === undefined ? {} : { labels: o.labels }), ...(o.image === undefined ? {} : { image: o.image }), ...(o.verifyImage === undefined ? {} : { verifyImage: o.verifyImage }),
    });
    const agentEnv = { [KEY_NAME[runtime]]: key };
    const evalKey = o.env[EVALUATOR_KEY_NAME] as string; // checked present by evaluatorProblems
    const evaluator = createEvaluatorPort({
      cfg, git, store, dossier, home: o.home, clock, workspace, baseReader, kitReader: dirReader(join(kitDir, "skills")), key: evalKey,
      notify: o.notify ?? ((line) => void process.stderr.write(line)),
      ...(o.labels === undefined ? {} : { labels: o.labels }), ...(o.verifyImage === undefined ? {} : { verifyImage: o.verifyImage }),
      ...(o.evaluatorApi === undefined ? {} : { api: o.evaluatorApi }), ...(o.evaluatorForTests === undefined ? {} : { forTests: o.evaluatorForTests }),
    });
    // Spec 4.4: the failing `setup` is run again on a clean container at base. The slot is made on first use by the workspace.
    const setupRunner = (): ReturnType<typeof verifyHeadSetupRunner> => async (req) => {
      const slot = await workspace.slotHandle();
      return await verifyHeadSetupRunner({ slot, project: git, ...gradingBase(cfg, o) }, cfg.project.commands.verify, o.runApi?.setupVerify)(req);
    };
    // Spec 4.4: the app sequence of a failed evaluation is run again on base, in a clean container of the same slot.
    const appSetup: SetupRunner = async (req) => await appSetupRunner({ slot: await workspace.slotHandle(), project: git, ...gradingBase(cfg, o) }, o.runApi?.startApp)(req);
    const deps: RunDeps = {
      cfg, store, git, home: o.home, dossier, workspace, evaluator, setupRunner: setupRunner(), appSetupRunner: appSetup, makeAgent: agentFactory(cfg.project, o.codexPricing), hostSchemaPath: fileURLToPath(schemaPath("handoff")), hostPlanSchemaPath: fileURLToPath(schemaPath("plan")),
      agentEnv, baseReader, kitReader: dirReader(join(kitDir, "skills")), scanner, ...(tokenProvider === undefined ? {} : { tokenProvider }),
      activeSwitch: () => (lostLock === undefined ? activeSwitch(o.home, cfg.project.id) : { name: "pause.lock-lost", source: "engine", at: clock().toISOString(), by: "engine" }), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now(), clock, tmpDir,
      startup: async () => {
        await sweepQuarantine(git, { tmpDir });
        await sweepStaleGraderRefs({ store, git, projectId: cfg.project.id, ownTask: cfg.task.task_id, baseBranch: cfg.project.repo.base_branch, notify: (line) => (o.notify ?? ((l) => void process.stderr.write(l)))(cleanPlain(line, 600)) });
        return await recoverCrashed({
          self: { taskId: cfg.task.task_id }, project: git, store, clock, tmpDir, home: o.home, redact: redactorOf(agentEnv),
          pushFor: () => ({ remoteUrl: cfg.remoteUrl, base: baseSha, scanner, ...(tokenProvider === undefined ? {} : { tokenProvider }) }),
          ...(o.labels === undefined ? {} : { slotLabels: o.labels }),
          ...(o.recoverSlots === undefined ? {} : { slots: o.recoverSlots }),
        });
      },
    };
    return {
      deps,
      close: release,
    };
  } catch (e) {
    try { release(); } catch (r) { throw new AggregateError([e, r], "openRuntime failed, and its locks could not be freed"); }
    throw e;
  }
}
