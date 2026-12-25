import { WorkspaceError, execInContainer } from "../workspace/index.ts";
import { checkTimeoutMs } from "../workspace/docker-cli.ts";
import type { ContainerHandle, ExecOptions, ExecResult } from "../workspace/index.ts";
import { TransferError } from "./errors.ts";

export type ExecFn = (opts: ExecOptions) => Promise<ExecResult>;

/** The runner container, or (in unit tests) anything that can run a command the way `docker exec` would. */
export type Runner = ContainerHandle | { exec: ExecFn };

// Explicit env for every git call in the workspace. The container's own env is the slot env (proxy, model key);
// these only switch off the user-level config, prompts and replace refs. The system config of the image holds
// nothing but `safe.directory` for the mirror.
export const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
};

// Applied with -c, which outranks the workspace's own config file (spec 7.4 rule 3).
const GIT_CONFIG: readonly string[] = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.attributesFile=/dev/null",
  "core.useReplaceRefs=false",
  "core.sparseCheckout=false",
  "core.untrackedCache=false",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
  "protocol.ext.allow=never",
  "credential.helper=",
  "gc.auto=0",
  "maintenance.auto=false",
];

/** `git` with an explicit git dir and work tree, and every override above. */
export function gitCmd(workDir: string, args: readonly string[]): string[] {
  const out = ["git", `--git-dir=${workDir}/.git`, `--work-tree=${workDir}`];
  for (const c of GIT_CONFIG) out.push("-c", c);
  return [...out, ...args];
}

/** `git` without a git dir, for `clone` (which makes it). */
export function gitCmdBare(args: readonly string[]): string[] {
  const out = ["git"];
  for (const c of GIT_CONFIG) out.push("-c", c);
  return [...out, ...args];
}

// execInContainer reports a failure of docker itself (container stopped, daemon error) as a non-zero exit
// code, which looks like a failure of the command. Every command therefore starts by writing a marker to
// stderr from /bin/sh (on the read-only root filesystem, so the agent cannot change it): no marker means
// the command never started, which is infrastructure, not hostile content.
const NO_SPACE = /No space left on device|Disk quota exceeded/i;
const MARKER = "kiln-exec\n";
const WRAP = `printf '${MARKER.replace("\n", "\\n")}' >&2; exec "$@"`;

export async function execOn(runner: Runner, opts: ExecOptions, timeoutMs: number): Promise<ExecResult> {
  checkTimeoutMs(timeoutMs, "transfer timeoutMs");
  const o: ExecOptions = { timeoutMs, ...opts, args: ["sh", "-c", WRAP, "sh", ...opts.args], env: { ...GIT_ENV, ...opts.env } };
  let r: ExecResult;
  try {
    r = "exec" in runner ? await runner.exec(o) : await execInContainer(runner, o);
  } catch (e) {
    if (e instanceof WorkspaceError) throw new TransferError("DOCKER_FAILED", `${e.code}: ${e.message.slice(0, 300)}`);
    throw e;
  }
  if (r.timedOut) throw new TransferError("EXEC_TIMEOUT", `command ${opts.args[0] ?? ""} timed out after ${timeoutMs} ms`);
  const started = r.stderr.length >= MARKER.length && r.stderr.toString("latin1", 0, MARKER.length) === MARKER;
  // A cut-off stream kills the client, and the collector drops stderr after that: no marker is expected then.
  if (r.truncated) return r;
  if (!started) throw new TransferError("EXEC_FAILED", `the command did not start in the runner: ${brief(r.stderr)}`);
  if (r.exitCode === null) throw new TransferError("EXEC_FAILED", "the command was killed from outside");
  // 126/127: not executable or not found. Above 128: killed by a signal (137 = SIGKILL, e.g. the OOM killer).
  if (r.exitCode !== null && (r.exitCode === 126 || r.exitCode === 127 || r.exitCode > 128)) {
    throw new TransferError("EXEC_FAILED", `the command in the runner was killed or cannot run (exit ${r.exitCode})`);
  }
  const stderr = r.stderr.subarray(MARKER.length);
  // A full disk is the environment's fault, not the content's. (Text in stderr can name files the agent chose, so
  // this can be provoked; the cost is a retry, which the caller bounds.)
  if (r.exitCode !== 0 && NO_SPACE.test(stderr.toString("latin1", 0, 4096))) throw new TransferError("EXEC_FAILED", "the runner's disk is full");
  return { ...r, stderr };
}

/** First bytes of stderr, printable ASCII only: the text comes from a container the agent controls. */
export function brief(buf: Buffer, max = 300): string {
  return buf.toString("utf8", 0, Math.min(buf.length, max * 2)).replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, max);
}
