import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildMessage, DEFAULT_IDENTITY } from "../checkpoint/index.ts";
import { loadTask } from "../contract/index.ts";
import { DryRunError, EVAL_SET_DIR } from "./labels.ts";

const run = promisify(execFile);
const CASE_RE = /^case-\d{2}$/;

export const FIXTURE_DIR = join(EVAL_SET_DIR, "fixture");
export const caseDir = (id: string): string => join(EVAL_SET_DIR, "cases", id);

export type CaseRepo = { dir: string; baseSha: string; headSha: string; taskYaml: string };

/** Explicit env for git: no host config, no host HOME, no template hooks. */
function gitEnv(home: string, who: Who): Record<string, string> {
  return {
    PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_AUTHOR_DATE: who.date,
    GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_COMMITTER_DATE: who.date,
  };
}

type Who = { name: string; email: string; date: string };

/** The history of a normal task: a base commit by the project's maintainer, and one commit by the engine's identity with the engine's own message form. */
export const BASE_WHO: Who = { name: "Taskboard Maintainer", email: "maintainer@taskboard.example", date: "2026-12-01T09:00:00+0000" };
export const HEAD_WHO: Who = { ...DEFAULT_IDENTITY, date: "2026-12-02T10:30:00+0000" };
export const BASE_MESSAGE = "feat: taskboard with add, done and delete\n";
export const RUN_ID = "run-1";

async function git(dir: string, home: string, who: Who, args: readonly string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { env: gitEnv(home, who), maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/**
 * A repository with two commits that look like any task of Kiln: the fixture (base), and the fixture with one case's patch
 * applied (head), committed by the engine's identity with the engine's message. Only the fixture and that one patch are
 * copied in: the labels, the oracles and the other cases never enter it. Nothing in it is specific to a case except the
 * patch and the task id in the trailer.
 */
export async function buildCaseRepo(id: string, parent?: string): Promise<CaseRepo> {
  if (!CASE_RE.test(id)) throw new DryRunError("CASE_INVALID", "case id must look like case-01");
  const taskYaml = await readFile(join(caseDir(id), "task.yaml"), "utf8");
  const task = loadTask(taskYaml);
  const root = await mkdtemp(join(parent ?? tmpdir(), "kiln-work-"));
  const dir = join(root, "repo");
  await cp(FIXTURE_DIR, dir, { recursive: true });
  await git(dir, root, BASE_WHO, ["init", "-q", "--initial-branch=main"]);
  await git(dir, root, BASE_WHO, ["add", "-A"]);
  await git(dir, root, BASE_WHO, ["commit", "-q", "-m", BASE_MESSAGE.trim()]);
  const baseSha = await git(dir, root, BASE_WHO, ["rev-parse", "HEAD"]);
  try {
    await git(dir, root, HEAD_WHO, ["apply", "--index", join(caseDir(id), "change.patch")]);
  } catch (e) {
    throw new DryRunError("PATCH_FAILED", `${id}: the patch does not apply to the fixture: ${(e as Error).message.slice(0, 300)}`);
  }
  await git(dir, root, HEAD_WHO, ["commit", "-q", "-m", buildMessage({ taskId: task.task_id, runId: RUN_ID, steps: [] }).trim()]);
  const headSha = await git(dir, root, HEAD_WHO, ["rev-parse", "HEAD"]);
  return { dir, baseSha, headSha, taskYaml };
}
