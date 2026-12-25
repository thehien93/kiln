import { checkpointRun, pushHead } from "../checkpoint/index.ts";
import type { FencedStore } from "./fenced-store.ts";
import type { CheckpointRequest, CheckpointResult } from "../checkpoint/index.ts";
import type { BaseReader } from "../context/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { compileGlobSet, gitTreeSource, loadGuardrailPaths } from "../guardrails/index.ts";
import type { GlobSet } from "../guardrails/index.ts";
import type { PushResult } from "../publish/index.ts";
import type { Store } from "../store/index.ts";
import { cloneWorkspace } from "../transfer/index.ts";
import { verifyGraded } from "../grader/index.ts";
import type { GradedVerify, VerifyGradedOptions } from "../grader/index.ts";
import type { VerifyOptions } from "../verify/index.ts";
import { createSlot, destroySlot, execInContainer, killContainerProcesses, startContainer } from "../workspace/index.ts";
import type { PoolOptions, Slot, SlotPool } from "../workspace/index.ts";
import { containerExec } from "./agent-exec.ts";
import { homeFilesFor, PLAN_SCHEMA_FILE, SCHEMA_FILE } from "./home.ts";
import { prespawn } from "./prespawn.ts";
import type { PrespawnPort } from "./prespawn.ts";
import type { RunConfig, Workspace } from "./types.ts";
import type { ExecFn } from "../adapters/agent/index.ts";

const WORK = "/work";
const HOME = "/home/kiln";
const CODEX_HOME = "/home/kiln/.codex";

export type DockerWorkspaceOptions = {
  cfg: RunConfig;
  git: ProjectGit;
  /** Fenced: the checkpoint and the push write through it. The raw store does not fit this type. */
  store: FencedStore;
  tmpDir: string;
  clock: () => Date;
  baseReader: BaseReader;
  slotId: string;
  /** The model key and nothing else (spec 7.4). */
  slotEnv: Readonly<Record<string, string>>;
  allowlist: readonly string[];
  /** Labels on every resource of the slot (tests use `kiln.test=<id>`). */
  labels?: Readonly<Record<string, string>>;
  image?: string;
  verifyImage?: string;
  /**
   * `workspace.ports` of the project at base, from `portsOf(cfg.project)`. Required, with no default: a caller that forgets it gets a slot
   * with no grader port, and the evaluator's app then cannot start (evaluate/app.ts). An empty record is an explicit "none".
   */
  ports: Readonly<Record<string, number>>;
  /** The number of the slot (ports are `base + index*10`). Default 0: one slot per process until the scheduler hands out numbers. */
  slotIndex?: number;
  /** The slot the scheduler's pool handed out (`RunContext.slot`). Borrowed: this workspace makes no slot of its own and never destroys it; the pool releases it. */
  slot?: Slot;
  /**
   * `kiln run`: the slot comes from a pool of one, the same pool and the same clean-up as under the scheduler. Made on first use
   * (`acquire` after `beforePool`) and given back by `destroy` (`release`, which quarantines a slot that cannot be removed). Not with `slot`.
   */
  pool?: SlotPool;
  /** Once, before the first `acquire` of `pool`: the leftovers of an earlier process (under the project lock). */
  beforePool?: () => Promise<unknown>;
  /** Called before a slot is made; throws to refuse (a slot in quarantine is never reused). */
  beforeCreate?: () => void;
  /** Test seam: the docker-backed functions. Default: the real ones. `grade` replaces `verifyGraded`; a result it accepts can only be made by the grader module, or by test-only support that a ratchet keeps out of production files. */
  api?: Partial<{ createSlot: typeof createSlot; destroySlot: typeof destroySlot; grade: (o: VerifyGradedOptions) => Promise<GradedVerify> }>;
};

/** The branch name in the workspace: the ref without `refs/heads/`. */
const branchOf = (ref: string): string => ref.replace(/^refs\/heads\//, "");

function port(slot: Slot): PrespawnPort {
  return {
    killAll: () => killContainerProcesses(slot.runner),
    async run(args, opts = {}) {
      const r = await execInContainer(slot.runner, {
        args, ...(opts.env === undefined ? {} : { env: opts.env }), ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
        ...(opts.maxOutputBytes === undefined ? {} : { maxOutputBytes: opts.maxOutputBytes }),
      });
      if (r.timedOut) throw new Error(`${String(args[0])} timed out in the runner`);
      return r;
    },
  };
}

/** What every grading container of the task shares, from the project config at BASE (never from the graded head). */
export function gradingBase(cfg: RunConfig, o: Pick<DockerWorkspaceOptions, "verifyImage" | "labels">): Pick<VerifyOptions, "writablePaths" | "dependencyPaths" | "rebuild" | "image" | "labels" | "database"> {
  const w = cfg.project.workspace;
  return {
    writablePaths: w?.writable_paths ?? [],
    // Each grading container (both runs, the setup classification, the app of the evaluator) gets its own database from the clean template.
    ...(wantsDatabase(cfg.project) ? { database: true } : {}),
    ...(w?.dependency_paths === undefined ? {} : { dependencyPaths: w.dependency_paths }),
    ...(w?.rebuild === undefined ? {} : { rebuild: w.rebuild }),
    ...(o.verifyImage === undefined ? {} : { image: o.verifyImage }),
    ...(o.labels === undefined ? {} : { labels: o.labels }),
  };
}

/** The docker functions of a pool that the test seam `api` replaces (only the ones it names). */
export function poolRunner(api: DockerWorkspaceOptions["api"]): Pick<PoolOptions, "create" | "destroy"> {
  return { ...(api?.createSlot === undefined ? {} : { create: api.createSlot }), ...(api?.destroySlot === undefined ? {} : { destroy: api.destroySlot }) };
}

/** Does the project at base ask for a database (`workspace.services: [postgres]`)? Unknown services were refused when the contract was loaded. */
export const wantsDatabase = (project: RunConfig["project"]): boolean => project.workspace?.services?.includes("postgres") ?? false;

/** The ports the project declares (`workspace.ports`), for `DockerWorkspaceOptions.ports`. */
export const portsOf = (project: RunConfig["project"]): Readonly<Record<string, number>> => project.workspace?.ports ?? {};

/** The workspace, and the slot behind it for the evaluator (it grades in the same slot, spec 7.4). */
export type DockerWorkspace = Workspace & { slotHandle(): Promise<Slot>; readonly slotIndex: number };

/**
 * A borrowed slot decides its own id: the id of the options is the slot's (a different one is refused), and the project and the port
 * names must be the slot's. A mismatch is a mistake of the caller's wiring, so it is a RangeError (a bug: it stops the run and is not retried).
 */
function borrowed(o: DockerWorkspaceOptions): DockerWorkspaceOptions {
  const s = o.slot;
  if (s === undefined) return o;
  if (s.projectId !== o.cfg.project.id) throw new RangeError(`the borrowed slot ${s.key} belongs to project ${s.projectId}, not ${o.cfg.project.id}`);
  if (o.slotId !== s.slotId) throw new RangeError(`the borrowed slot is ${s.slotId}, the workspace was given slotId ${o.slotId}`);
  const [want, have] = [Object.keys(o.ports).sort().join(","), Object.keys(s.ports).sort().join(",")];
  if (want !== have) throw new RangeError(`the borrowed slot ${s.key} has ports [${have}], the project declares [${want}]`);
  return o;
}

/** One slot for the whole task, made on first use and removed by `destroy` (spec 7.4 rule 1). */
export function dockerWorkspace(input: DockerWorkspaceOptions): DockerWorkspace {
  const o = borrowed(input);
  const { cfg, git } = o;
  const projectId = cfg.project.id;
  const api = { createSlot, destroySlot, grade: verifyGraded, ...o.api };
  let slot: Slot | undefined = o.slot;
  let guard: GlobSet | undefined;
  const ensure = async (): Promise<Slot> => {
    if (slot !== undefined) return slot;
    o.beforeCreate?.();
    if (o.pool !== undefined) {
      await o.beforePool?.();
      const got = await o.pool.acquire(cfg.task.task_id);
      if (got.kind === "full") throw new Error(`no slot for this task: ${got.quarantined} of ${got.size} slot(s) of project ${projectId} are in quarantine: \`kiln slots\` lists them, \`kiln slots clear <id>\` clears one`);
      slot = got.slot;
      return slot;
    }
    await api.destroySlot(projectId, o.slotId);
    slot = await api.createSlot({
      projectId, slotId: o.slotId, mirrorPath: git.mirrorGit, env: o.slotEnv, allowlist: o.allowlist,
      ...(o.labels === undefined ? {} : { labels: o.labels }), ...(o.image === undefined ? {} : { image: o.image }),
      ...(wantsDatabase(cfg.project) ? { database: true } : {}),
      // The evaluator grades the app on the grader lane of this slot: without `workspace.ports.app` it cannot start (evaluate/app.ts).
      ...(Object.keys(o.ports).length === 0 ? {} : { ports: o.ports, slotIndex: o.slotIndex ?? 0 }),
    });
    return slot;
  };
  const agentExec: ExecFn = async (req) => containerExec(await ensure().then((s) => s.runner))(req);
  return {
    slotHandle: ensure,
    slotIndex: o.slotIndex ?? 0,
    slot: { projectId, slotId: o.slotId },
    agentExec,
    paths: { cwd: WORK, settings: `${HOME}/.claude/settings.json`, schema: `${HOME}/${SCHEMA_FILE}`, planSchema: `${HOME}/${PLAN_SCHEMA_FILE}`, home: HOME, codexHome: CODEX_HOME },
    async prepare(i) {
      const s = await ensure();
      await startContainer(s.runner); // verify leaves the runner stopped (owner note on PR #68)
      await cloneWorkspace(git, s.runner, { sha: i.sha, base: i.base, branch: branchOf(cfg.ref), onNonEmpty: "wipe" });
      guard ??= compileGlobSet(await loadGuardrailPaths(cfg.kitDir));
      const homeRoot = i.runtime === "claude" ? HOME : CODEX_HOME;
      return await prespawn(port(s), {
        workDir: WORK, homeRoot, homeFiles: await homeFilesFor(i.runtime, o.baseReader, cfg.kitDir),
        setup: i.setup, tree: gitTreeSource(git.engineGit, i.sha), guard,
      });
    },
    async changedFiles() {
      const r = await execInContainer((await ensure()).runner, {
        args: ["git", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
        cwd: WORK, env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024,
      });
      if (r.truncated) return ["(more than 1 MiB of changed paths)"];
      if (r.timedOut || r.exitCode !== 0) throw new Error(`git status in the runner failed (exit ${r.exitCode})`);
      return r.stdout.toString("utf8").split("\0").filter((e) => e !== "").map((e) => e.slice(3));
    },
    async checkpoint(req: CheckpointRequest): Promise<CheckpointResult> {
      return await checkpointRun({ project: git, store: o.store, runner: (await ensure()).runner, clock: o.clock, tmpDir: o.tmpDir }, req);
    },
    async push(req: CheckpointRequest, head: string): Promise<PushResult> {
      return await pushHead({ project: git, store: o.store }, req, head);
    },
    /** Spec 2 (P10): the head against the grader of the task's base, and against its own grader too when it touches it. The ONLY verify of the loop. */
    async verify(sha: string, verifyId: string): Promise<GradedVerify> {
      const { commands } = cfg.project;
      return await api.grade({
        slot: await ensure(), project: git, base: cfg.baseSha, head: sha, task: cfg.task.task_id, baseBranch: cfg.project.repo.base_branch, verifyId,
        budgetMs: cfg.limits.stage_timeout_min * 60_000, now: () => o.clock().getTime(), kitDir: cfg.kitDir,
        commands: { setupInstall: commands.setup_install, verify: commands.verify }, ...gradingBase(cfg, o),
      });
    },
    async destroy() {
      if (o.slot !== undefined) return; // borrowed from the pool
      if (o.pool !== undefined) {
        if (slot !== undefined) await o.pool.release(cfg.task.task_id);
        slot = undefined;
        return;
      }
      if (slot !== undefined) await api.destroySlot(projectId, o.slotId);
      slot = undefined;
    },
  };
}
