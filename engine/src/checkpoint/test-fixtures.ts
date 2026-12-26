import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createProjectRepos, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { CLEAN } from "../publish/fixtures/refs.ts";
import { Store } from "../store/index.ts";
import type { ExecFn } from "../transfer/index.ts";
import type { ExecOptions, ExecResult } from "../workspace/index.ts";
import type { CheckpointContext, CheckpointRequest } from "./checkpoint.ts";

export const TASK = "proj#1";
export const RUN = "r-0001";
export const REF = "refs/heads/kiln/proj-1";
export const NOW = new Date("2026-12-05T10:00:00Z");

const IDENT = ["-c", "user.name=agent", "-c", "user.email=agent@example.invalid"];

/** Runs the command on this machine instead of in a container: same argument array, env, cwd and stdin. */
export function localRunner(home: string): { exec: ExecFn; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    exec: (o: ExecOptions) => new Promise<ExecResult>((resolve, reject) => {
      const [, , , , ...inner] = o.args;
      calls.push([...inner]);
      const [cmd, ...rest] = o.args;
      const env = { PATH: process.env["PATH"] ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...o.env };
      const child = spawn(cmd!, rest, { env, cwd: o.cwd, stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const limit = o.maxOutputBytes ?? 8 * 1024 * 1024;
      let size = 0;
      let truncated = false;
      child.stdout.on("data", (c: Buffer) => {
        if (truncated) return;
        const kept = c.length > limit - size ? c.subarray(0, Math.max(limit - size, 0)) : c;
        size += kept.length;
        if (kept.length > 0) { out.push(kept); o.onStdout?.(kept); }
        if (kept.length < c.length) { truncated = true; child.kill("SIGKILL"); }
      });
      child.stderr.on("data", (c: Buffer) => { err.push(c); });
      child.stdin.on("error", () => undefined);
      child.stdin.end(o.stdin);
      child.once("error", reject);
      child.once("close", (exitCode, signal) => resolve({ exitCode, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut: false, truncated }));
    }),
  };
}

export async function wgit(cwd: string, args: string[], input?: string): Promise<string> {
  const r = await runGit([...IDENT, ...args], { cwd, ...(input === undefined ? {} : { input }) });
  return r.stdout.toString("utf8").trim();
}

export interface Fx {
  dir: string;
  project: ProjectGit;
  base: string;
  work: string;
  remote: string;
  store: Store;
  runner: ReturnType<typeof localRunner>;
  killed: number[];
  ctx: CheckpointContext;
  req: (over?: Partial<CheckpointRequest>) => CheckpointRequest;
}

export const BASE_FILES = { "README.md": "readme\n", "AGENTS.md": "parent agents\n", src: { "a.ts": "one\n" }, ".gitignore": "ignored/\n*.log\n" };

export async function makeFx(files: Parameters<typeof commitFiles>[1] = BASE_FILES): Promise<Fx> {
  const dir = await tmp();
  const project = await createProjectRepos(join(dir, "project"));
  const base = await commitFiles(project.engineGit, files, { branch: "main" });
  const work = join(dir, "work");
  await runGit(["clone", "--quiet", "--no-local", "--no-checkout", "--", project.engineGit, work], { cwd: dir });
  await wgit(work, ["checkout", "--quiet", "-B", "kiln/proj-1", base]);
  const remote = await initBare(join(dir, "remote.git"));
  const store = Store.open(join(dir, "store.sqlite"), { clock: () => NOW });
  store.createTask({ id: TASK, project: "proj", maxRuns: 10 });
  const runner = localRunner(join(dir, "home"));
  await mkdir(join(dir, "home"), { recursive: true });
  const killed: number[] = [];
  const ctx: CheckpointContext = {
    project, store, runner, clock: () => NOW, tmpDir: join(dir, "private"), outputPaths: [],
    kill: async () => { killed.push(runner.calls.length); },
    paths: { workDir: work, scratchDir: join(dir, "scratch"), mirrorDir: project.engineGit },
  };
  const req = (over: Partial<CheckpointRequest> = {}): CheckpointRequest => ({
    project: "proj", taskId: TASK, runId: RUN, role: "implement", assignedSha: base, ref: REF, handoff: null,
    push: { remoteUrl: remote, base, scanner: CLEAN }, ...over,
  });
  return { dir, project, base, work, remote, store, runner, killed, ctx, req };
}

export async function put(work: string, file: string, content: string | Buffer): Promise<void> {
  await mkdir(join(work, file, ".."), { recursive: true });
  await writeFile(join(work, file), content);
}

export async function show(gitDir: string, sha: string, path: string): Promise<string | null> {
  const r = await runGit(["cat-file", "blob", `${sha}:${path}`], { gitDir, okExitCodes: [128] });
  return r.exitCode === 0 ? r.stdout.toString("utf8") : null;
}

export async function listTree(gitDir: string, sha: string): Promise<string[]> {
  return (await runGit(["ls-tree", "-r", "--name-only", sha], { gitDir })).stdout.toString("utf8").split("\n").filter(Boolean);
}
