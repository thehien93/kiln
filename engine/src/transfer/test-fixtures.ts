import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createProjectRepos, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { commitFiles, tmp } from "../git/test-helpers.ts";
import type { ExecOptions, ExecResult } from "../workspace/index.ts";
import type { ExecFn } from "./runner.ts";

export const REF = "refs/heads/kiln/t1";
const IDENT = ["-c", "user.name=agent", "-c", "user.email=agent@example.invalid"];

export interface Fixture {
  dir: string;
  project: ProjectGit;
  /** A commit on `main` in engine.git: the SHA "assigned" to the workspace. */
  base: string;
}

export async function makeFixture(files: Parameters<typeof commitFiles>[1] = { "a.txt": "one\n" }): Promise<Fixture> {
  const dir = await tmp();
  const project = await createProjectRepos(join(dir, "project"));
  const base = await commitFiles(project.engineGit, files, { branch: "main" });
  return { dir, project, base };
}

export async function wgit(cwd: string, args: string[], input?: string | Uint8Array): Promise<string> {
  const r = await runGit([...IDENT, ...args], { cwd, ...(input === undefined ? {} : { input }) });
  return r.stdout.toString("utf8").trim();
}

/** A plain working repo cloned from engine.git and checked out at `sha`, on branch kiln/t1. */
export async function workRepo(f: Fixture, name = "work", sha = f.base): Promise<string> {
  const dir = join(f.dir, name);
  await runGit(["clone", "--quiet", "--no-local", "--no-checkout", "--", f.project.engineGit, dir], { cwd: f.dir });
  await wgit(dir, ["checkout", "--quiet", "-B", "kiln/t1", sha]);
  return dir;
}

export async function commitIn(dir: string, file: string, content: string | Buffer, msg = `change ${randomBytes(6).toString("hex")}`): Promise<string> {
  await mkdir(join(dir, file, ".."), { recursive: true });
  await writeFile(join(dir, file), content);
  await wgit(dir, ["add", "-A"]);
  await wgit(dir, ["commit", "--quiet", "-m", msg]);
  return await wgit(dir, ["rev-parse", "HEAD"]);
}

/** `git bundle create` the way the runner does it: one ref, the assigned SHA as prerequisite. */
export async function makeBundle(f: Fixture, work: string, name = "out.bundle", opts: { ref?: string; exclude?: string[] } = {}): Promise<string> {
  const file = join(f.dir, name);
  const excl = (opts.exclude ?? [f.base]).map((s) => `^${s}`);
  await wgit(work, ["bundle", "create", "--quiet", file, opts.ref ?? REF, ...excl]);
  return file;
}

/** Everything that could change when engine.git is written: refs, and the object database. */
export async function snapshot(f: Fixture): Promise<string> {
  const g = f.project.engineGit;
  const refs = (await runGit(["for-each-ref", "--format=%(objectname) %(refname)"], { gitDir: g })).stdout.toString();
  const count = (await runGit(["count-objects", "-v"], { gitDir: g })).stdout.toString();
  const all = (await runGit(["cat-file", "--batch-all-objects", "--batch-check"], { gitDir: g })).stdout.toString();
  return `${refs}\n${count}\n${all}`;
}

/**
 * A runner that runs the command on this machine instead of in a container: same argument array, same
 * explicit env. Used by unit tests to cover the git checks with local repos; the docker tests cover the
 * real path.
 */
export function localRunner(home: string): { exec: ExecFn } {
  return {
    exec: (o: ExecOptions) => new Promise<ExecResult>((resolve, reject) => {
      const [cmd, ...rest] = o.args;
      const env = { PATH: process.env["PATH"] ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...o.env };
      const child = spawn(cmd!, rest, { env, cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const limit = o.maxOutputBytes ?? 8 * 1024 * 1024;
      let size = 0;
      let truncated = false;
      let timedOut = false;
      const timer = o.timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, o.timeoutMs);
      child.stdout.on("data", (c: Buffer) => {
        if (truncated) return;
        const kept = c.length > limit - size ? c.subarray(0, Math.max(limit - size, 0)) : c;
        size += kept.length;
        if (kept.length > 0) { out.push(kept); o.onStdout?.(kept); }
        if (kept.length < c.length) { truncated = true; child.kill("SIGKILL"); }
      });
      child.stderr.on("data", (c: Buffer) => { err.push(c); });
      child.once("error", reject);
      child.once("close", (exitCode, signal) => {
        if (timer) clearTimeout(timer);
        resolve({ exitCode, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut, truncated });
      });
    }),
  };
}
