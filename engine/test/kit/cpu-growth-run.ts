import { spawn } from "node:child_process";

const CHILD = new URL("./cpu-growth-child.ts", import.meta.url).pathname;
// A child needs to load the kit code: waited for by condition (`ready`), on a machine that may be loaded.
const STARTUP_MS = 60_000;
/** Longest one scan may take. Linear work needs well under a second at 1 MiB even on a loaded host; a quadratic rule needs minutes. */
export const STEP_LIMIT_MS = 10_000;

/**
 * Runs a suite of the growth measurement in a child process. Resolves with the first failure (the run stops there), or []
 * when every input is within the bound. A scan that does not return within `stepLimitMs` kills the child and counts as a
 * failure that names the input and size; it is never counted as "fast enough".
 */
export function runSuite(suite: string, stepLimitMs = STEP_LIMIT_MS): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, suite], { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
    let last = "before the first step";
    let pending = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: string[] | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const arm = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => finish([`${last}: no result within ${ms} ms, the child was killed: it grows too fast`]), ms);
    };
    arm(STARTUP_MS);
    child.stderr.on("data", (c: Buffer) => { stderr = (stderr + c.toString("utf8")).slice(-4000); });
    child.stdout.on("data", (c: Buffer) => {
      pending += c.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
        const [kind, a, b] = pending.slice(0, nl).split("\t");
        pending = pending.slice(nl + 1);
        if (kind === "step") last = `${a}: one scan at ${b} bytes`;
        if (kind === "bad") return finish([[a, b].filter((x) => x !== undefined).join("\t")]);
        if (kind === "done") return finish([]);
        arm(stepLimitMs);
      }
    });
    child.on("close", (code) => finish(new Error(`the growth child exited with ${code} before a verdict\n${stderr}`)));
  });
}
