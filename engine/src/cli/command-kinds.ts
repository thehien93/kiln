import type { InterventionKind } from "../store/index.ts";

/**
 * Every command of a person, and what it does to the metrics (spec 9). A command that changes the way of a task names the kind of
 * `human.intervention` it writes; one that does not says why. A new command without an entry here fails the ratchet
 * `engine/test/ratchet/interventions.test.ts`, so nobody adds a way to act on a task that the report cannot see.
 */
export type CommandEffect = { kind: InterventionKind } | { none: string };

export const COMMAND_EFFECT: Readonly<Record<string, CommandEffect>> = Object.freeze({
  run: { none: "runs one task the way the engine would; the person's start is the request, not help" },
  start: { none: "starts the engine" },
  install: { none: "installs files; no task changes" },
  doctor: { none: "reads and checks" },
  pause: { none: "a flag of the whole project (NOT_INTERVENTIONS.project_switch)" },
  resume: { none: "with no task: removes the pause flags of the project. With a task (`kiln resume <task>`): the state table's `resume` event writes the kind `resume` in the transition's own transaction" },
  status: { none: "a read (NOT_INTERVENTIONS.status_read)" },
  report: { none: "a read (NOT_INTERVENTIONS.status_read)" },
  slots: { none: "clears a quarantined slot of the pool; no task changes its way" },
  abandon: { kind: "abandon" },
  breaker: { kind: "breaker_reset" },
  reverts: { kind: "reverts_cleared" },
});
