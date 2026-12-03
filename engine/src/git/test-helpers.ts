import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "./run.ts";

const ENTRY = Symbol("entry");
export interface Entry {
  [ENTRY]: true;
  mode: string;
  content: string | Buffer;
}
export type Files = { [name: string]: string | Buffer | Entry | Files };

/** A tree entry with an explicit mode: "100755" exec, "120000" symlink (content is the target), "160000" gitlink (content is a commit sha). */
export function entry(mode: string, content: string | Buffer): Entry {
  return { [ENTRY]: true, mode, content };
}

export async function tmp(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "kiln-git-test-"));
}

export async function cleanup(...dirs: string[]): Promise<void> {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
}

export async function initBare(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await runGit(["init", "--bare", "--quiet", "--template=", "--initial-branch=main", dir], { cwd: dir });
  return dir;
}

async function writeTree(gitDir: string, files: Files): Promise<string> {
  const lines: Buffer[] = [];
  for (const [name, value] of Object.entries(files)) {
    if (typeof value === "object" && ENTRY in value) {
      if (value.mode === "160000") {
        lines.push(Buffer.from(`160000 commit ${value.content.toString()}\t${name}\0`));
      } else {
        const blob = await runGit(["hash-object", "-w", "--stdin"], { gitDir, input: value.content });
        lines.push(Buffer.from(`${value.mode} blob ${blob.stdout.toString().trim()}\t${name}\0`));
      }
    } else if (typeof value === "object" && !Buffer.isBuffer(value)) {
      const sha = await writeTree(gitDir, value as Files);
      lines.push(Buffer.from(`040000 tree ${sha}\t${name}\0`));
    } else {
      const blob = await runGit(["hash-object", "-w", "--stdin"], { gitDir, input: value as string | Buffer });
      lines.push(Buffer.from(`100644 blob ${blob.stdout.toString().trim()}\t${name}\0`));
    }
  }
  const t = await runGit(["mktree", "-z", "--missing"], { gitDir, input: Buffer.concat(lines) });
  return t.stdout.toString().trim();
}

/** Commit a whole tree without needing a work tree. Pass `date` so SHAs differ on purpose. */
export async function commitFiles(
  gitDir: string, files: Files, opts: { parent?: string; branch?: string; date?: string; message?: string } = {},
): Promise<string> {
  const tree = await writeTree(gitDir, files);
  const date = opts.date ?? "2026-01-01T00:00:00Z";
  const args = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", tree, "-m", opts.message ?? "c"];
  if (opts.parent) args.push("-p", opts.parent);
  const r = await runGit(args, { gitDir, env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  const sha = r.stdout.toString().trim();
  if (opts.branch) await runGit(["update-ref", `refs/heads/${opts.branch}`, sha], { gitDir });
  return sha;
}

/** Plain git with the caller's env and NO isolation: used only as a control. */
export async function plainGit(args: string[], env: Record<string, string>): Promise<string> {
  return await new Promise((resolve, reject) => {
    execFile("git", args, { cwd: tmpdir(), env: { PATH: process.env["PATH"] ?? "", ...env } }, (e, out, err) => {
      if (e) reject(new Error(`${e.message}\n${err}`));
      else resolve(out);
    });
  });
}

export async function writeExec(path: string, body: string): Promise<void> {
  await writeFile(path, body, { mode: 0o755 });
}
