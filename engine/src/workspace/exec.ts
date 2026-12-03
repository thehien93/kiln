import type { ContainerHandle } from "./container.ts";
import { killContainerProcesses } from "./container.ts";
import { runDocker, DEFAULT_MAX_OUTPUT } from "./docker-cli.ts";
import type { RunResult } from "./docker-cli.ts";
import { secretsOf, withEnvFile } from "./env.ts";
import { InvalidSpecError } from "./errors.ts";

export interface ExecOptions {
  /** Program and arguments. An array, never a shell string. */
  args: readonly string[];
  /** Added to the container env for this command only. Passed through a removed 0600 file. */
  env?: Readonly<Record<string, string>>;
  stdin?: Buffer | string;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Per stream (default 8 MiB). */
  maxOutputBytes?: number;
  timeoutMs?: number;
  user?: string;
  cwd?: string;
}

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
  const env = opts.env ?? {};
  const secrets = [...c.secrets, ...secretsOf(env)];
  const run = (file: string | undefined): Promise<RunResult> => {
    const args = ["exec"];
    if (opts.stdin !== undefined) args.push("-i");
    if (opts.user) args.push("--user", opts.user);
    if (opts.cwd) args.push("--workdir", opts.cwd);
    if (file) args.push("--env-file", file);
    args.push(c.name, ...opts.args);
    return runDocker(args, {
      bin: c.bin, stdin: opts.stdin, timeoutMs: opts.timeoutMs, onStdout: opts.onStdout, onStderr: opts.onStderr,
      maxOutputBytes: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT, secrets,
    });
  };
  const result = await withEnvFile(env, (file) => run(file)).catch(async (e: unknown) => {
    if (e instanceof Error && e.name === "ExecCallbackError") await killContainerProcesses(c);
    throw e;
  });
  if (result.timedOut || result.truncated) await killContainerProcesses(c);
  return result;
}
