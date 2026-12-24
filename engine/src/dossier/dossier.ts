import { realpathSync } from "node:fs";
import { join } from "node:path";
import { ContractError, loadPlan, loadTask } from "../contract/index.ts";
import type { Plan, Task } from "../contract/index.ts";
import { DossierError } from "./errors.ts";
import { checkProjectId, taskDirName } from "./names.ts";
import { readFileSafe, resolveDir, writeFileAtomic } from "./safe-fs.ts";

export type Dossier = {
  /** Absolute path of `$KILN_HOME/projects/<project>/tasks/<encoded task id>`. */
  readonly root: string;
  readonly taskId: string;
  readonly projectId: string;
};

export const MAX_CONTRACT_MD_BYTES = 256 * 1024;
const MAX_FILE = 1024 * 1024;

const enc = new TextEncoder();

export function dossierPath(home: string, projectId: string, taskId: string): string {
  return join(home, "projects", checkProjectId(projectId), "tasks", taskDirName(taskId));
}

/** Handle to an existing dossier. Throws `missing` when it was never created, `symlink` when its folder is a link. */
export function openDossier(home: string, projectId: string, taskId: string): Dossier {
  let realHome: string;
  try {
    realHome = realpathSync(home);
  } catch (err) {
    throw new DossierError("missing", `KILN_HOME ${home} does not exist`, { cause: err });
  }
  const root = join(realHome, "projects", checkProjectId(projectId), "tasks", taskDirName(taskId));
  resolveDir(realHome, ["projects", projectId, "tasks", taskDirName(taskId)], false);
  return { root, taskId, projectId };
}

/**
 * Create the dossier folders and write `task.yaml` (immutable). Calling it again with the same text is a
 * no-op; different text for the same task is an error (`frozen`). `taskYaml` is validated by loadTask.
 */
export function initDossier(home: string, projectId: string, taskYaml: string): { dossier: Dossier; task: Task } {
  const task = loadTask(taskYaml);
  const name = taskDirName(task.task_id);
  checkProjectId(projectId);
  const realHome = realpathSync(home);
  const root = resolveDir(realHome, ["projects", projectId, "tasks", name], true);
  for (const dir of ["handoffs", "evidence", "brief"]) resolveDir(root, [dir], true);
  const dossier: Dossier = { root, taskId: task.task_id, projectId };
  writeOnceOrSame(dossier, "task.yaml", enc.encode(taskYaml));
  return { dossier, task };
}

/** What `writeTaskYamlBeforeClaim` needs to be true: the task is in INTAKE (the scheduler claims only QUEUED) and has never been claimed. */
export type UnclaimedProof = { readonly taskId: string; readonly state: "INTAKE"; readonly everClaimed: false };

/**
 * Intake's write of `task.yaml` (spec 3: before the first claim a ticket edit updates `task.yaml` in the same version; after
 * a claim it is immutable). Same text: no-op. Other text: replaced, and only with proof that the task is in INTAKE and was never
 * claimed, so that a caller cannot rewrite the contract of a running task. Everything after the claim still uses `initDossier`.
 */
export function writeTaskYamlBeforeClaim(home: string, projectId: string, taskYaml: string, proof: UnclaimedProof): { dossier: Dossier; task: Task } {
  const task = loadTask(taskYaml);
  if (proof.state !== "INTAKE" || proof.everClaimed !== false || proof.taskId !== task.task_id) {
    throw new DossierError("frozen", "task.yaml may be replaced only for the task that is in INTAKE and was never claimed");
  }
  try {
    return initDossier(home, projectId, taskYaml);
  } catch (err) {
    if (!(err instanceof DossierError) || err.code !== "frozen") throw err;
  }
  const dossier = openDossier(home, projectId, task.task_id);
  writeFileAtomic(dossier.root, ["task.yaml"], enc.encode(taskYaml), { mode: "replace" });
  return { dossier, task };
}

export function readTask(d: Dossier): Task {
  const buf = readFileSafe(d.root, ["task.yaml"], MAX_FILE);
  if (buf === undefined) throw new DossierError("missing", "task.yaml");
  return loadTask(buf);
}

/**
 * Write the frozen contract: `contract.md` (rendered by the caller) and `plan.json`, the validated plan the
 * progress computation uses as the frozen step list (spec 5.1). Written once: the same content again is a
 * no-op, anything else is `frozen`. A re-plan needs its own contract version, which this module does not model.
 */
export function freezeContract(d: Dossier, plan: Plan, contractMd: string): void {
  const task = readTask(d);
  const checked = loadPlan(JSON.stringify(plan), { task });
  const md = enc.encode(contractMd);
  if (md.length > MAX_CONTRACT_MD_BYTES) throw new DossierError("too_large", `contract.md over ${MAX_CONTRACT_MD_BYTES} bytes`);
  writeOnceOrSame(d, "plan.json", enc.encode(`${JSON.stringify(checked, null, 2)}\n`));
  writeOnceOrSame(d, "contract.md", md);
}

/** The frozen plan, or undefined before the Plan stage ends. A plan.json edited into invalid shape is `corrupt`. */
export function readPlan(d: Dossier): Plan | undefined {
  const buf = readFileSafe(d.root, ["plan.json"], MAX_FILE);
  if (buf === undefined) return undefined;
  try {
    return loadPlan(buf, { task: readTask(d) });
  } catch (err) {
    if (err instanceof ContractError) throw new DossierError("corrupt", `plan.json: ${err.message}`, { cause: err });
    throw err;
  }
}

function writeOnceOrSame(d: Dossier, file: string, data: Uint8Array): void {
  try {
    writeFileAtomic(d.root, [file], data, { mode: "create" });
    return;
  } catch (err) {
    if (!(err instanceof DossierError) || err.code !== "exists") throw err;
  }
  const have = readFileSafe(d.root, [file], MAX_FILE);
  if (have === undefined || Buffer.compare(have, data) !== 0) {
    throw new DossierError("frozen", `${file} already exists with different content`);
  }
}

/** Replace a file the engine owns and recomputes (progress.json). */
export function replaceFile(d: Dossier, segments: readonly string[], data: Uint8Array): void {
  writeFileAtomic(d.root, segments, data, { mode: "replace" });
}

