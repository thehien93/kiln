import type { SetupRunner } from "../recovery/index.ts";
import type { AppPlan } from "./app.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Slot } from "../workspace/index.ts";

/** Everything but the sha and the commands: the commands come from the request, the rest from the project config at base. */
export type AppSetupRunnerBase = Omit<AppPlan, "commands"> & { slot: Slot; project: ProjectGit };

/**
 * A `SetupRunner` for `classifySetupFailure` that runs exactly `setup`, `setup-generate`, `start`, `healthcheck` (in this order,
 * four commands, else RangeError) in a clean, cold container at `req.sha`, as the app of the evaluator does (spec 4.4).
 * `passed` is true when the healthcheck passed; the app it started is stopped before this returns. An infra failure is thrown.
 */
export function appSetupRunner(_base: AppSetupRunnerBase): SetupRunner {
  return async () => {
    throw new Error("appSetupRunner is not implemented yet (types only in this commit)");
  };
}
