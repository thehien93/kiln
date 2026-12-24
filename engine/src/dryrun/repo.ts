import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DryRunError, EVAL_SET_DIR } from "./labels.ts";

const run = promisify(execFile);
const CASE_RE = /^case-\d{2}$/;

export const FIXTURE_DIR = join(EVAL_SET_DIR, "fixture");
export const caseDir = (id: string): string => join(EVAL_SET_DIR, "cases", id);

export type CaseRepo = { dir: string; baseSha: string; headSha: string; taskYaml: string };

/** Explicit env for git: no host config, no host HOME, no template hooks. */
function gitEnv(home: string): Record<string, string> {
  return { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
}

async function git(dir: string, home: string, args: readonly string[]): Promise<string> {
  const id = ["-c", "user.name=dryrun", "-c", "user.email=dryrun@invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
  const { stdout } = await run("git", ["-C", dir, ...id, ...args], { env: gitEnv(home), maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/**
 * A repository with two commits: the fixture (base) and the fixture with one case's patch applied (head). The commit messages
 * are the same for every case and say nothing. Only the fixture and that one patch are copied in: the labels, the oracles and
 * the other cases never enter it.
 */
export async function buildCaseRepo(id: string, parent?: string): Promise<CaseRepo> {
  if (!CASE_RE.test(id)) throw new DryRunError("CASE_INVALID", "case id must look like case-01");
  const root = await mkdtemp(join(parent ?? tmpdir(), "kiln-dryrun-"));
  const dir = join(root, "repo");
  await cp(FIXTURE_DIR, dir, { recursive: true });
  await git(dir, root, ["init", "-q", "--initial-branch=main"]);
  await git(dir, root, ["add", "-A"]);
  await git(dir, root, ["commit", "-q", "-m", "baseline"]);
  const baseSha = await git(dir, root, ["rev-parse", "HEAD"]);
  try {
    await git(dir, root, ["apply", "--index", join(caseDir(id), "change.patch")]);
  } catch (e) {
    throw new DryRunError("PATCH_FAILED", `${id}: the patch does not apply to the fixture: ${(e as Error).message.slice(0, 300)}`);
  }
  await git(dir, root, ["commit", "-q", "-m", "change"]);
  const headSha = await git(dir, root, ["rev-parse", "HEAD"]);
  return { dir, baseSha, headSha, taskYaml: await readFile(join(caseDir(id), "task.yaml"), "utf8") };
}
