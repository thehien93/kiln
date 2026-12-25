import { verifyHead } from "../verify/index.ts";
import type { VerifyOptions, VerifyReport } from "../verify/index.ts";
import type { SetupRunner } from "./setup.ts";

const INSTALL_STAGES = new Set(["export", "prepare", "install", "rebuild"]);

/** Did the install part of a verify run fail? Reaching the `verify` stage means setup passed, whatever verify said. */
export function setupFailed(r: VerifyReport): boolean {
  if (r.stage === "integrity") return r.integrity?.phase === "install";
  return r.outcome !== "passed" && INSTALL_STAGES.has(r.stage);
}

/**
 * The real runner: `verifyHead` builds a clean container with a cold cache for every call (spec 7.4). It can run the
 * install command only (one command, as `setup_install` of project.yaml); the app-start sequence of the evaluator
 * needs its own runner. `base` carries everything but the sha and the commands.
 */
export function verifyHeadSetupRunner(base: Omit<VerifyOptions, "sha" | "commands">, verifyCommand: string, run: typeof verifyHead = verifyHead): SetupRunner {
  return async (req) => {
    if (req.commands.length !== 1) throw new RangeError("the verify runner runs the install command only (one command)");
    const r = await run({ ...base, sha: req.sha, commands: { setupInstall: req.commands[0]!.join(" "), verify: verifyCommand } });
    return { passed: !setupFailed(r), logTail: r.logTail };
  };
}
