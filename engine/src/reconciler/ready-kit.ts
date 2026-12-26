import { PROJECT, openRead, sha } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import type { FakePr } from "../pr/test-fixtures.ts";

// Not a test: builds the evidence of a finished Finalize for the tests of the duty that marks a PR ready (ready-duty.ts).
export const HEAD = sha(2);
export const branchOf = (n: number): string => `kiln/proj-${n}`;
export const idOf = (n: number): string => `proj#${n}`;
export const graphql = (r: Rig): number => r.github.log.filter((l) => l === "POST /graphql").length;
export const status = (r: Rig, n: number): string | undefined => r.store.getTask(idOf(n))?.status;
export const transitions = (r: Rig, n: number): string[] => r.store.listEvents(idOf(n)).filter((e) => e.type === "task.transition").map((e) => (e.payload as { event: string }).event);

export type Finished = { pr: FakePr; id: string };
/**
 * A task that Finalize finished: accepted at HEAD, pushed at HEAD, the draft PR open at HEAD, `pr.opened`, `pr.linked` and `task.completed` recorded, in the order
 * the loop writes them. `over` changes one fact so a test can break exactly one of the conditions.
 */
export function finished(r: Rig, n: number, over: { draft?: boolean; prHead?: string; acceptedHead?: string; pushedHead?: string; linked?: boolean; completed?: boolean; author?: string; state?: "open" | "closed"; reportedForeign?: string } = {}): Finished {
  const id = idOf(n);
  r.task(id, "PR_OPEN", { claimed: true });
  r.state.reads.set(String(n), openRead()); // the ticket is read at every tick and is unchanged
  const ref = `refs/heads/${branchOf(n)}`;
  r.store.beginPush(PROJECT, ref, over.pushedHead ?? HEAD);
  r.store.promotePush(PROJECT, ref);
  const pr = r.github.addPr({ headRef: branchOf(n), headSha: over.prHead ?? HEAD, draft: over.draft ?? true, ...(over.author === undefined ? {} : { author: over.author }), ...(over.state === undefined ? {} : { state: over.state }) });
  if (over.reportedForeign !== undefined) r.store.appendEvent({ taskId: id, type: "task.transition", payload: { from: "PR_OPEN", to: "BLOCKED", event: "head-diverged", detail: over.reportedForeign, attempts: 0, infra: 0 } }); // a foreign head the engine reported before: the PR phase does not report it again
  r.store.appendEvent({ taskId: id, type: "eval.findings", payload: { decision: "accept", headSha: over.acceptedHead ?? HEAD, text: "ok" } });
  r.store.appendEvent({ taskId: id, type: "pr.opened", payload: { number: pr.number, url: "u", headSha: HEAD } });
  if (over.linked !== false) r.store.appendEvent({ taskId: id, type: "pr.linked", payload: { number: pr.number } });
  if (over.completed !== false) r.store.appendEvent({ taskId: id, type: "task.completed", payload: { reason: "complete", detail: "d" } });
  return { pr, id };
}
