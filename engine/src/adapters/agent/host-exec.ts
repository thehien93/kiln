import { spawn } from "node:child_process";
import type { ExecExit, ExecFn, ExecHandle } from "./types.ts";

export type HostExecOptions = {
  /** Map the program name in argv[0] to the real command and leading arguments. Default: run argv as given. */
  resolve?: (program: string) => readonly string[];
};

/**
 * Runs the CLI as a child of this process, with an argument array and exactly the given env. For tests and the
 * smoke test: the engine itself runs agents through the container exec of issue #7.
 */
export function createHostExec(options: HostExecOptions = {}): ExecFn {
  return async (request) => {
    const [program, ...rest] = request.argv;
    if (program === undefined) throw new Error("empty argv");
    const [cmd, ...lead] = options.resolve?.(program) ?? [program];
    if (cmd === undefined) throw new Error("resolve returned an empty command");
    const child = spawn(cmd, [...lead, ...rest], {
      env: { ...request.env },
      cwd: request.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exit = new Promise<ExecExit>((resolve) => {
      child.on("error", (err) => resolve({ code: null, signal: null, startError: `${err.name}: ${(err as NodeJS.ErrnoException).code ?? err.message}` }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    // EPIPE when the process exits before reading its prompt, and errors after the end of a stream: never uncaught.
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", () => {});
    child.stdin.end(request.stdin);
    const handle: ExecHandle = {
      stdout: child.stdout,
      stderr: child.stderr,
      exit,
      kill: (signal) => {
        child.kill(signal);
      },
    };
    return handle;
  };
}
