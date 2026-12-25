import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadVerdict } from "../contract/index.ts";
import type { Verdict, VerifyResult } from "../contract/index.ts";
import { runDirName } from "../dossier/index.ts";
import { buildPrFromDossier, ensureDraftPr } from "../pr/index.ts";
import type { PrClient } from "../pr/index.ts";
import { say, word } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { backoffMs } from "./classify.ts";
import { refTip, verifiedBySha } from "./facts.ts";
import { label } from "./perform.ts";
import { classifyFor, recordEnd, writeEvent } from "./state.ts";
import { noteBlocked } from "./steps.ts";
import { FINDINGS_EVENT } from "./summary.ts";
import type { FindingsPayload } from "./summary.ts";
import { move } from "./transition.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

export const PR_OPENED_EVENT = "pr.opened";
export const PR_LINKED_EVENT = "pr.linked";

/**
 * What Finalize needs (spec 4.1). Absent: the loop ends at the accept, as it did before (`kiln run` without a GitHub repository).
 * - `client`: the PR client of the engine's own repository.
 * - `linkTracker`: tells the ticket about the PR. It MUST be idempotent per PR number (`TrackerAdapter.commentOnce` with a marker),
 *   because a crash between the comment and the `pr.linked` event runs it again.
 * - `knownSecrets`: values that must never reach the PR body.
 */
export type FinalizePort = {
  client: PrClient;
  linkTracker?: (pr: { number: number; url: string }) => Promise<void>;
  knownSecrets: readonly string[];
};

type Accepted = { head: string; verify: VerifyResult; verdict: Verdict };

/** The accepted head, from the store: the newest `accept` of the evaluator, its verify result, and its verdict file from the dossier. */
function acceptedHead(d: RunDeps): Accepted | undefined {
  const id = d.cfg.task.task_id;
  const events = d.store.listEvents(id);
  const accepted = events.filter((e) => e.type === FINDINGS_EVENT && (e.payload as FindingsPayload).decision === "accept").at(-1);
  if (accepted === undefined) return undefined;
  const head = (accepted.payload as FindingsPayload).headSha;
  const v = verifiedBySha(d.store, id).get(head);
  if (v === undefined || !v.passed || v.result === null) return undefined;
  const run = d.store.getRun(accepted.runId ?? -1);
  if (run === undefined) return undefined;
  const text = readFileSync(join(d.dossier.root, "evidence", runDirName(label(run.seq)), "verdict.json"), "utf8");
  return { head, verify: v.result, verdict: loadVerdict(text, { task: d.cfg.task, expectedHeadSha: head }) };
}

/**
 * An infrastructure failure of Finalize (GitHub, the network). The table has no `infra-error` row for PR_OPEN (the task is not
 * running), so the retries are counted here, in `run.infra` events of the scope `finalize`, with the same ceiling and backoff as
 * everywhere (spec 4.3), and the end is BLOCKED through the only row that blocks a PR_OPEN task for a person (`head-diverged`, class policy, detail says why): the table has no PR_OPEN row for the infra ceiling, which is a gap to name to the owner. Never an attempt.
 */
async function retryLater(d: RunDeps, why: CleanText): Promise<TaskEnd | undefined> {
  const n = d.store.listEvents(d.cfg.task.task_id).filter((e) => e.type === "run.infra" && (e.payload as { scope?: string }).scope === "finalize").length + 1;
  writeEvent(d, { type: "run.infra", payload: { scope: "finalize", why: why.slice(0, 500), infra: n } });
  if (n >= d.cfg.limits.max_infra_retries) return noteBlocked(d, move(d, "head-diverged", {}, say`${n} retries to open the pull request did not work; the last: ${why}`));
  await d.sleep(backoffMs(n));
  return undefined;
}

const has = (d: RunDeps, type: string, n: number): boolean => d.store.listEvents(d.cfg.task.task_id).some((e) => e.type === type && (e.payload as { number?: number }).number === n);

/**
 * The task is PR_OPEN and no `task.completed` is recorded: open the draft PR, record it once, tell the tracker once. Every step
 * reads what exists first, so a crash between any two of them is finished by the next run: the PR is found by its branch
 * (`ensureDraftPr`), `pr.opened` is written once per PR number, `pr.linked` once per number after the idempotent tracker call.
 * The pause, the budget and a cancel are checked by the loop before every step, so none of them gets a PR.
 */
export async function finalizeStep(d: RunDeps): Promise<TaskEnd | undefined> {
  const port = d.finalize;
  if (port === undefined) return recordEnd(d, { status: "done", reason: "complete", detail: say`the evaluator accepted the head` });
  const accepted = acceptedHead(d);
  if (accepted === undefined) return recordEnd(d, { status: "blocked", reason: "policy", detail: say`no verified head with an accepting verdict is recorded: no pull request is opened` });
  const tip = await refTip(d.git.engineGit, d.cfg.ref);
  if (tip !== accepted.head) return noteBlocked(d, move(d, "head-diverged", {}, say`the branch is at ${word(String(tip).slice(0, 8))}, the accepted head is ${word(accepted.head.slice(0, 8))}`));
  try {
    const built = buildPrFromDossier({ home: d.home, projectId: d.cfg.project.id, taskId: d.cfg.task.task_id }, { verify: accepted.verify, verdict: accepted.verdict, knownSecrets: port.knownSecrets });
    const res = await ensureDraftPr({ client: port.client, branch: d.cfg.ref.replace(/^refs\/heads\//, ""), title: built.title, body: built.body, verifiedSha: accepted.head });
    switch (res.kind) {
      case "opened": {
        const n = res.pr.number;
        if (!has(d, PR_OPENED_EVENT, n)) writeEvent(d, { type: PR_OPENED_EVENT, payload: res.event.payload });
        if (port.linkTracker !== undefined && !has(d, PR_LINKED_EVENT, n)) {
          await port.linkTracker({ number: n, url: res.pr.url });
          writeEvent(d, { type: PR_LINKED_EVENT, payload: { number: n } });
        }
        return recordEnd(d, { status: "done", reason: "complete", detail: say`draft pull request #${n} is open for ${word(accepted.head.slice(0, 8))}` });
      }
      case "head-diverged":
        return noteBlocked(d, move(d, "head-diverged", {}, say`the pull request or the branch is at ${word(res.headSha.slice(0, 8))}, the accepted head is ${word(res.verifiedSha.slice(0, 8))}`));
      case "foreign-pr":
        return noteBlocked(d, move(d, "head-diverged", {}, say`pull request #${res.pr.number} on the task branch is not the engine's: a person must look`));
      case "settled":
        return noteBlocked(d, move(d, "head-diverged", {}, say`pull request #${res.pr.number} on the task branch is ${word(res.pr.state)}: a person must decide`));
      case "head-not-pushed":
        return await retryLater(d, say`the accepted head ${word(accepted.head.slice(0, 8))} is not on GitHub yet`);
    }
  } catch (e) {
    const f = classifyFor(d, e);
    if (f.kind === "bug") throw e;
    if (f.kind === "policy" || f.kind === "config") return recordEnd(d, { status: "blocked", reason: f.kind, detail: f.message });
    return await retryLater(d, f.message);
  }
}
