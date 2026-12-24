import type { SetupRunner } from "../recovery/index.ts";
import { startEvalApp } from "./app.ts";
import type { AppPlan, AppResult, AppStartOptions } from "./app.ts";
import { EvaluateFailure } from "./errors.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Slot } from "../workspace/index.ts";

/** Everything but the sha and the commands: the commands come from the request, the rest from the project config at base. */
export type AppSetupRunnerBase = Omit<AppPlan, "commands"> & { slot: Slot; project: ProjectGit };

/**
 * A `SetupRunner` for `classifySetupFailure` that runs exactly `setup`, `setup-generate`, `start`, `healthcheck` (in this order,
 * four commands, else RangeError) in a clean, cold container at `req.sha`, as the app of the evaluator does (spec 4.4). `passed` is
 * true when the healthcheck passed; the app it started is stopped before this returns. A start that did not pass is `passed: false`
 * with the tail of its output. An infra failure, and anything that could not be removed afterwards, is thrown (infra): the
 * classifier counts it as a failed try, never as a pass.
 */
export function appSetupRunner(base: AppSetupRunnerBase, startApp: (o: AppStartOptions) => Promise<AppResult> = startEvalApp): SetupRunner {
  return async (req) => {
    if (req.commands.length !== 4) throw new RangeError("the app runner runs exactly four commands: setup, setup-generate, start, healthcheck");
    const [setupInstall, setupGenerate, start, healthcheck] = req.commands.map((c) => c.join(" ")) as [string, string, string, string];
    const r = await startApp({ ...base, commands: { setupInstall, setupGenerate, start, healthcheck }, sha: req.sha });
    if (!r.ok) {
      if (r.failure.cleanupFailed) throw new EvaluateFailure("docker_failed", `the app run at ${req.sha} left resources behind (stage ${r.failure.stage})`, undefined, true);
      return { passed: false, logTail: r.failure.logTail };
    }
    if (!(await r.app.stop())) throw new EvaluateFailure("docker_failed", `the app of ${req.sha} could not be removed`, undefined, true);
    return { passed: true, logTail: "" };
  };
}
