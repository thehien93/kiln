import { validateAgainst } from "../contract/validate.ts";
import { taskTypeOf } from "./parse.ts";
import type { ParsedTicket } from "./parse.ts";
import type { TaskContract } from "./types.ts";
import type { TrackerTicket } from "../tracker/types.ts";

/** Spec 3 example: all four verification tiers. Which tiers a type needs is a project decision for later; the schema only needs a non-empty set. */
export const DEFAULT_VERIFICATION: readonly string[] = Object.freeze(["V1", "V2", "V3", "V4"]);

export const taskIdOf = (projectId: string, ref: string, version: number): string => `${projectId}#${ref}${version > 1 ? `@v${version}` : ""}`;

/**
 * The Task Contract for a ticket that passed the gate, checked against `spec/task.schema.json` before it is returned.
 * `depends_on` names the project's tickets WITHOUT a version: "all versions" (spec 3). `objective` falls back to the title.
 */
export function buildTask(i: {
  ticket: TrackerTicket;
  parsed: ParsedTicket;
  projectId: string;
  version: number;
  fetchedAt: string;
}): TaskContract {
  const { ticket, parsed } = i;
  const task: TaskContract = {
    task_id: taskIdOf(i.projectId, ticket.ref, i.version),
    type: taskTypeOf(parsed) ?? "feature",
    title: parsed.title,
    objective: parsed.description === "" ? parsed.title : parsed.description,
    acceptance_criteria: parsed.acceptanceCriteria,
    verification: { required: [...DEFAULT_VERIFICATION] },
    source: { tracker: "github", url: ticket.url, fetched_at: i.fetchedAt },
    readiness: "ready",
  };
  if (parsed.constraints.length > 0) task.constraints = parsed.constraints;
  if (parsed.dependsOn.length > 0) task.depends_on = parsed.dependsOn.map((n) => `${i.projectId}#${n}`);
  // Throws ContractError (class policy) if the task does not match the schema: a ticket never produces an unchecked contract.
  return validateAgainst<TaskContract>("task", task);
}
