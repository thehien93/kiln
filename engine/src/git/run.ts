import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitError } from "./errors.ts";
import { assertAbsoluteDir } from "./validate.ts";

export interface RunGitOptions {
  /** Bare repo to operate on, passed as `--git-dir`. Also the default cwd. */
  gitDir?: string;
  cwd?: string;
  /** Extra env for this call only (e.g. a push token). Never appears in an error. */
  env?: Readonly<Record<string, string>>;
  input?: string | Uint8Array;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Exit codes that are a normal answer rather than an error (e.g. 1 for `rev-parse --quiet`). */
  okExitCodes?: readonly number[];
}

export interface RunGitResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const ERROR_STDERR_CHARS = 4000;
const MIN_SECRET_LENGTH = 6;

// A caller may not override anything that isolates git from the machine.
const PROTECTED_ENV = new Set([
  "PATH", "HOME", "GIT_DIR", "GIT_WORK_TREE", "GIT_EXEC_PATH", "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_PARAMETERS",
  "GIT_TERMINAL_PROMPT", "GIT_ALLOW_PROTOCOL", "GIT_NO_REPLACE_OBJECTS",
  "GIT_TEMPLATE_DIR", "XDG_CONFIG_HOME", "GIT_ATTR_NOSYSTEM", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
]);

// Applied with -c, which outranks the repo's own config file.
const FIXED_CONFIG: readonly string[] = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.attributesFile=/dev/null",
  "core.untrackedCache=false",
  "protocol.ext.allow=never",
  "credential.helper=",
  "gc.auto=0",
  "maintenance.auto=false",
  "fetch.recurseSubmodules=false",
  "submodule.recurse=false",
  "transfer.advertiseSID=false",
];

let neutralHome: string | undefined;
function getNeutralHome(): string {
  if (neutralHome === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "kiln-git-home-"));
    process.on("exit", () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort at exit */ }
    });
    neutralHome = dir;
  }
  return neutralHome;
}

function baseEnv(): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: getNeutralHome(),
    XDG_CONFIG_HOME: join(getNeutralHome(), "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/false",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    GIT_ALLOW_PROTOCOL: "file:https:ssh",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TEMPLATE_DIR: "",
    GIT_PAGER: "cat",
    GIT_EDITOR: ":",
    GCM_INTERACTIVE: "never",
    LC_ALL: "C",
    LANG: "C",
  };
}

function checkExtraEnv(extra: Readonly<Record<string, string>> | undefined): void {
  for (const [key, value] of Object.entries(extra ?? {})) {
    // Only the key is ever named in a message, never the value.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new GitError("INVALID_ARGUMENT", "invalid env key");
    }
    if (PROTECTED_ENV.has(key)) {
      throw new GitError("INVALID_ARGUMENT", `env key ${key} may not be overridden`);
    }
    if (typeof value !== "string" || value.includes("\0")) {
      throw new GitError("INVALID_ARGUMENT", `invalid env value for ${key}`);
    }
  }
}

function makeRedactor(extra: Readonly<Record<string, string>> | undefined): (s: string) => string {
  const secrets = Object.values(extra ?? {})
    .filter((v) => v.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text.replace(/(\w+:\/\/)[^/@\s]*@/g, "$1***@");
    for (const s of secrets) out = out.split(s).join("***");
    return out;
  };
}

interface Collected {
  chunks: Buffer[];
  size: number;
}

/**
 * The only way the engine runs git. Argument array, explicit env, no shell.
 * Every later module goes through here.
 */
export async function runGit(args: readonly string[], opts: RunGitOptions = {}): Promise<RunGitResult> {
  checkExtraEnv(opts.env);
  const redact = makeRedactor(opts.env);
  for (const a of args) {
    if (typeof a !== "string" || a.includes("\0")) {
      throw new GitError("INVALID_ARGUMENT", "git argument must be a string without NUL");
    }
  }
  const gitDir = opts.gitDir === undefined ? undefined : assertAbsoluteDir(opts.gitDir, "git dir");
  const cwd = opts.cwd ?? gitDir;
  if (cwd === undefined) throw new GitError("INVALID_ARGUMENT", "runGit needs cwd or gitDir");

  const full: string[] = [];
  for (const c of FIXED_CONFIG) full.push("-c", c);
  if (gitDir !== undefined) full.push(`--git-dir=${gitDir}`);
  full.push(...args);

  const env = { ...baseEnv(), ...(opts.env ?? {}) };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOut = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const label = redact(`git ${args.slice(0, 3).join(" ")}`.slice(0, 200));

  return await new Promise<RunGitResult>((resolve, reject) => {
    const child = spawn("git", full, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const out: Collected = { chunks: [], size: 0 };
    const err: Collected = { chunks: [], size: 0 };
    let settled = false;
    let failure: GitError | undefined;

    const killGroup = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch { /* already gone */ }
    };
    const fail = (e: GitError): void => {
      failure ??= e;
      killGroup();
    };
    const timer = setTimeout(() => {
      fail(new GitError("TIMEOUT", `${label} timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      out.size += d.length;
      if (out.size > maxOut) {
        fail(new GitError("OUTPUT_LIMIT", `${label} produced more than ${maxOut} bytes`));
        return;
      }
      out.chunks.push(d);
    });
    child.stderr.on("data", (d: Buffer) => {
      if (err.size < MAX_STDERR_BYTES) {
        err.chunks.push(d);
        err.size += d.length;
      }
    });
    child.stdin.on("error", () => { /* git may exit before reading all input */ });
    child.on("error", (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const code = (e as NodeJS.ErrnoException).code ?? "unknown";
      reject(new GitError("SPAWN_FAILED", `could not start git (${code})`));
    });
    child.on("close", (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stderr = redact(Buffer.concat(err.chunks).toString("utf8")).trim().slice(0, ERROR_STDERR_CHARS);
      if (failure) {
        reject(failure);
      } else if (exitCode === null) {
        reject(new GitError("GIT_SIGNALED", `${label} was killed by a signal`, { stderr }));
      } else if (exitCode !== 0 && !(opts.okExitCodes ?? []).includes(exitCode)) {
        reject(new GitError("GIT_FAILED", `${label} failed with exit ${exitCode}: ${stderr}`, { exitCode, stderr }));
      } else {
        resolve({ stdout: Buffer.concat(out.chunks), stderr, exitCode });
      }
    });

    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export async function runGitText(args: readonly string[], opts: RunGitOptions = {}): Promise<string> {
  return (await runGit(args, opts)).stdout.toString("utf8");
}
