import type { ContainerHandle } from "./container.ts";
import { killContainerProcesses } from "./container.ts";
import { runDocker, checkTimeoutMs, DEFAULT_MAX_OUTPUT, MAX_DOCKER_TIMEOUT_MS } from "./docker-cli.ts";
import type { RunResult } from "./docker-cli.ts";
import { closeSync } from "node:fs";
import { ENV_FILE_FD_PATH, openEnvFd, secretsOf } from "./env.ts";
import { InvalidSpecError } from "./errors.ts";

export interface ExecOptions {
  /** Program and arguments. An array, never a shell string. */
  args: readonly string[];
  /** Added to the container env for this command only. Passed through a pipe, never in the arguments and never on disk. */
  env?: Readonly<Record<string, string>>;
  stdin?: Buffer | string;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Per stream (default 8 MiB). */
  maxOutputBytes?: number;
  /** The command is the work and has its own, longer limit (default EXEC_CEILING_MS). Past it the client is killed and the container's processes with it. */
  timeoutMs?: number;
  cwd?: string;
}

/** A command that was given no limit still ends: 2 hours. The stall rule of the run loop is shorter; this is the last resort. */
export const EXEC_CEILING_MS = MAX_DOCKER_TIMEOUT_MS;

export type ExecResult = RunResult;

/**
 * Run a command in a running container. Resolves with the exit code, also when it is non-zero.
 * When the timeout fires or an output stream passes its limit, `timedOut` or `truncated` is set,
 * and every process in the container is killed and the container restarted (see killContainerProcesses):
 * killing the docker client alone would leave the command running inside. Throws for a throwing callback
 * or when docker cannot be run. A failure of docker itself shows as the client's exit code.
 */
export async function execInContainer(c: ContainerHandle, opts: ExecOptions): Promise<ExecResult> {
  if (opts.args.length === 0) throw new InvalidSpecError("exec needs a command");
  checkTimeoutMs(opts.timeoutMs ?? EXEC_CEILING_MS, "exec timeoutMs");
  const env = opts.env ?? {};
  const secrets = [...c.secrets, ...secretsOf(env)];
  const fd3 = openEnvFd(env);
  const run = (): Promise<RunResult> => {
    const args = ["exec"];
    if (opts.stdin !== undefined) args.push("-i");
    if (opts.cwd) args.push("--workdir", opts.cwd);
    if (fd3 !== undefined) args.push("--env-file", ENV_FILE_FD_PATH);
    args.push(c.name, ...opts.args);
    return runDocker(args, {
      bin: c.bin, stdin: opts.stdin, fd3, timeoutMs: opts.timeoutMs ?? EXEC_CEILING_MS, onStdout: opts.onStdout, onStderr: opts.onStderr,
      maxOutputBytes: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT, secrets,
    });
  };
  const result = await run().finally(() => { if (fd3 !== undefined) closeSync(fd3); }).catch(async (e: unknown) => {
    if (e instanceof Error && e.name === "ExecCallbackError") await killContainerProcesses(c);
    throw e;
  });
  if (result.timedOut || result.truncated) await killContainerProcesses(c);
  return result;
}
