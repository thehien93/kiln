import { checkpointRun } from "../checkpoint/index.ts";
import type { CheckpointRequest, CheckpointResult } from "../checkpoint/index.ts";
import type { BaseReader } from "../context/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { compileGlobSet, gitTreeSource, loadGuardrailPaths } from "../guardrails/index.ts";
import type { GlobSet } from "../guardrails/index.ts";
import type { Store } from "../store/index.ts";
import { cloneWorkspace } from "../transfer/index.ts";
import { verifyHead } from "../verify/index.ts";
import type { VerifyReport } from "../verify/index.ts";
import { createSlot, destroySlot, execInContainer, killContainerProcesses, startContainer } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { containerExec } from "./agent-exec.ts";
import { homeFilesFor, SCHEMA_FILE } from "./home.ts";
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
  store: Store;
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

/** One slot for the whole task, made on first use and removed by `destroy` (spec 7.4 rule 1). */
export function dockerWorkspace(o: DockerWorkspaceOptions): Workspace {
  const { cfg, git } = o;
  const projectId = cfg.project.id;
  let slot: Slot | undefined;
  let guard: GlobSet | undefined;
  const need = (): Slot => {
    if (slot === undefined) throw new Error("the slot does not exist yet");
    return slot;
  };
  const ensure = async (): Promise<Slot> => {
    if (slot !== undefined) return slot;
    await destroySlot(projectId, o.slotId);
    slot = await createSlot({
      projectId, slotId: o.slotId, mirrorPath: git.mirrorGit, env: o.slotEnv, allowlist: o.allowlist,
      ...(o.labels === undefined ? {} : { labels: o.labels }), ...(o.image === undefined ? {} : { image: o.image }),
    });
    return slot;
  };
  const agentExec: ExecFn = (req) => containerExec(need().runner)(req);
  return {
    slot: { projectId, slotId: o.slotId },
    agentExec,
    paths: { cwd: WORK, settings: `${HOME}/.claude/settings.json`, schema: `${HOME}/${SCHEMA_FILE}`, home: HOME, codexHome: CODEX_HOME },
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
    async checkpoint(req: CheckpointRequest): Promise<CheckpointResult> {
      return await checkpointRun({ project: git, store: o.store, runner: need().runner, clock: o.clock, tmpDir: o.tmpDir }, req);
    },
    async verify(sha: string, verifyId: string): Promise<VerifyReport> {
      const { commands, workspace } = cfg.project;
      return await verifyHead({
        slot: need(), project: git, sha, verifyId, commands: { setupInstall: commands.setup_install, verify: commands.verify },
        writablePaths: workspace?.writable_paths ?? [], ...(o.verifyImage === undefined ? {} : { image: o.verifyImage }),
        ...(o.labels === undefined ? {} : { labels: o.labels }),
      });
    },
    async destroy() {
      if (slot !== undefined) await destroySlot(projectId, o.slotId);
      slot = undefined;
    },
  };
}
