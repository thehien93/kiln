import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Real git, for the tests of the diff parser (L49, L82): a throwaway repo in a temp directory, identity set with `-c`
// (never the global config), two commits, and the three outputs that `wholeDiffProblems` compares.
const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
export type Git = (...a: string[]) => string;
export type Kind = { name: string; setup: (d: string, g: Git) => void; change: (d: string, g: Git) => void; flags?: string[]; files?: string[]; sha256?: boolean };
export type RealGit = { diff: string; numstat: Buffer; raw: Buffer };

const quiet = { encoding: "utf8" as const, stdio: ["ignore", "pipe", "ignore"] as ("ignore" | "pipe")[] };

export function realGit(k: Kind): RealGit {
  const dir = mkdtempSync(join(tmpdir(), "kiln-shape-"));
  try {
    const env = { PATH: process.env["PATH"] ?? "", HOME: dir };
    const g: Git = (...a) => execFileSync("git", [...ID, ...a], { cwd: dir, env, ...quiet });
    const bytes = (...a: string[]): Buffer => execFileSync("git", [...ID, ...a], { cwd: dir, env, stdio: ["ignore", "pipe", "ignore"] });
    g("init", "-q", "-b", "main", ...(k.sha256 === true ? ["--object-format=sha256"] : []));
    k.setup(dir, g);
    g("add", "-A");
    g("commit", "-q", "-m", "base");
    k.change(dir, g);
    g("add", "-A");
    g("commit", "-q", "-m", "SECRET commit message");
    const opts = k.flags ?? ["--full-index"];
    return {
      diff: g("diff", ...opts, "HEAD~1", "HEAD"),
      numstat: bytes("diff", "--numstat", "-z", ...opts, "HEAD~1", "HEAD"),
      raw: bytes("diff", "--raw", "-z", "--no-abbrev", ...opts, "HEAD~1", "HEAD"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const w = (d: string, f: string, c: string | Buffer): void => { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), c); };
export const mv = (d: string, a: string, b: string): void => { mkdirSync(dirname(join(d, b)), { recursive: true }); renameSync(join(d, a), join(d, b)); };
export const lines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i}\n`).join("");
export const reorder = (): string => lines(30).replace("line 5\nline 6\n", "line 6\nline 5\n");
export const bin = (seed: number, edit = false): Buffer => Buffer.from(Array.from({ length: 20000 }, (_, i) => (edit && i === 9999 ? 255 : (i * seed + (i >> 8)) % 251)));
export const nested = (d: string, msg: string): void => {
  const sub = join(d, "sub");
  mkdirSync(sub, { recursive: true });
  const g = (...a: string[]): string => execFileSync("git", [...ID, ...a], { cwd: sub, env: { PATH: process.env["PATH"] ?? "", HOME: d }, ...quiet });
  if (!existsSync(join(sub, ".git"))) g("init", "-q", "-b", "main");
  w(sub, "f", msg);
  g("add", "-A");
  g("commit", "-q", "-m", msg);
};
export const MOVE = ["-M", "--full-index"];
export const COPY = ["-C", "--find-copies-harder", "--full-index"];
