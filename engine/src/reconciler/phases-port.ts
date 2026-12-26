import type { TrackerAdapter } from "../tracker/index.ts";
import type { PhasesPort } from "./types.ts";

export interface GithubPhasesPortOptions {
  adapter: TrackerAdapter;
  /** The login the engine's token acts as: a close by this login is the engine's own. */
  engineLogin: string;
}

/**
 * `PhasesPort` over the tracker adapter. `finish` is safe to call again after a death between the close and its record:
 * the adapter reports no close of its own for a ticket that is closed already, so the port reads the closure and says
 * whether the engine's login made it.
 */
export function githubPhasesPort(opts: GithubPhasesPortOptions): PhasesPort {
  return {
    async move(ref, to) {
      await opts.adapter.transition(ref, to);
    },
    async finish(ref) {
      const r = await opts.adapter.transition(ref, "done");
      if (r.engineClosure !== undefined) return { engineClosure: r.engineClosure };
      if (r.alreadyClosed !== true) return {};
      const c = await opts.adapter.closure(ref);
      if (c.open || c.stateReason !== "completed" || c.closedBy === null || c.closedBy.login.toLowerCase() !== opts.engineLogin.toLowerCase()) return {};
      return { engineClosure: { ticket: (await opts.adapter.get(ref)).url, at: c.closedAt } };
    },
  };
}
