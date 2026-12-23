import { GithubError } from "../doctor/github.ts";
import type { GithubResponse } from "../doctor/github.ts";
import { checkCreated, checkEvents, checkIssue, checkIssueList } from "./schemas.ts";
import type { GithubIssue } from "./schemas.ts";
import { TrackerError } from "./types.ts";
import type {
  CommentReceipt,
  ListReadyResult,
  TicketClosure,
  TicketPhase,
  TrackerAdapter,
  TrackerTicket,
  TransitionReceipt,
} from "./types.ts";

/**
 * What the adapter needs from GitHub: reads, and writes. The reads are `GithubClient` of the doctor. The write
 * transport is NOT here: it belongs to the GitHub write client of `engine/src/pr/` (#33), which must give the
 * installation token `Issues: write` (spec 7.2). Until it exists, only tests pass an implementation.
 */
export interface GithubIssuesApi {
  get(path: string): Promise<GithubResponse>;
  send(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<GithubResponse>;
}

export interface GithubIssuesOptions {
  api: GithubIssuesApi;
  owner: string;
  repo: string;
  /** `tracker.query.labels` of project.yaml: a ticket is ready when it is open and carries all of them. */
  readyLabels: readonly string[];
  /** `tracker.states` of project.yaml. `done` is always "closed" for GitHub. */
  states: { claimed: string; review: string; blocked: string; done?: string };
  needsClarificationLabel?: string;
  /** Issues per page. Small on purpose: 100 bodies of 64 KiB would pass the 1 MiB answer cap of the client. */
  perPage?: number;
  maxPages?: number;
  maxEventPages?: number;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,49}$/;
const REF = /^[1-9][0-9]{0,9}$/;
const PR_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~\-/]{1,300}$/;
export const MAX_COMMENT_CHARS = 10_000;
const EVENTS_PER_PAGE = 100;

function config(ok: boolean, what: string): void {
  if (!ok) throw new TrackerError("INVALID_CONFIG", `the GitHub Issues setting ${what} is not valid`);
}

export function createGithubIssuesAdapter(opts: GithubIssuesOptions): TrackerAdapter {
  const perPage = opts.perPage ?? 30;
  const maxPages = opts.maxPages ?? 5;
  const maxEventPages = opts.maxEventPages ?? 10;
  const ncLabel = opts.needsClarificationLabel ?? "kiln:needs-clarification";
  config(NAME.test(opts.owner) && opts.owner !== "." && opts.owner !== "..", "owner");
  config(NAME.test(opts.repo) && opts.repo !== "." && opts.repo !== "..", "repo");
  config(opts.readyLabels.length > 0 && opts.readyLabels.every((l) => LABEL.test(l)), "ready labels");
  config((opts.states.done ?? "closed") === "closed", "states.done (GitHub issues close)");
  const phaseLabel: Record<Exclude<TicketPhase, "done">, string> = {
    claimed: opts.states.claimed,
    review: opts.states.review,
    blocked: opts.states.blocked,
    "needs-clarification": ncLabel,
  };
  for (const l of Object.values(phaseLabel)) config(LABEL.test(l), "state label");
  config(Number.isInteger(perPage) && perPage >= 1 && perPage <= 100, "perPage");
  config(Number.isInteger(maxPages) && maxPages >= 1 && maxPages <= 50, "maxPages");
  config(Number.isInteger(maxEventPages) && maxEventPages >= 1 && maxEventPages <= 50, "maxEventPages");

  const base = `/repos/${opts.owner}/${opts.repo}`;
  const guardRef = (ref: string): void => {
    if (!REF.test(ref)) throw new TrackerError("INVALID_REQUEST", "the ticket reference is not an issue number");
  };

  async function call(run: () => Promise<GithubResponse>, expected: readonly number[]): Promise<unknown> {
    let res: GithubResponse;
    try {
      res = await run();
    } catch (e) {
      if (e instanceof GithubError) throw new TrackerError("UPSTREAM", `GitHub gave no usable answer (${e.code})`);
      throw new TrackerError("UPSTREAM", "GitHub gave no usable answer");
    }
    if (res.status === 404 || res.status === 410) throw new TrackerError("NOT_FOUND", "the ticket or the repository does not exist for this token");
    if (!expected.includes(res.status)) throw new TrackerError("UNEXPECTED_STATUS", `GitHub answered with status ${res.status}`);
    return res.body;
  }

  const toTicket = (i: GithubIssue): TrackerTicket => ({
    ref: String(i.number),
    url: i.html_url,
    title: i.title,
    body: (i.body ?? "").replace(/\r\n?/g, "\n"),
    labels: i.labels.map((l) => l.name),
    open: i.state === "open",
    stateReason: i.state_reason ?? null,
    closedAt: i.closed_at ?? null,
    updatedAt: i.updated_at,
  });

  async function getIssue(ref: string): Promise<GithubIssue> {
    guardRef(ref);
    const issue = checkIssue(await call(() => opts.api.get(`${base}/issues/${ref}`), [200]));
    // An issue number can also name a pull request: that is not a ticket.
    if (issue.pull_request !== undefined) throw new TrackerError("NOT_FOUND", "the number names a pull request, not a ticket");
    return issue;
  }

  async function listReady(): Promise<ListReadyResult> {
    const labels = encodeURIComponent(opts.readyLabels.join(","));
    const tickets: TrackerTicket[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const path = `${base}/issues?state=open&labels=${labels}&per_page=${perPage}&page=${page}`;
      const items = checkIssueList(await call(() => opts.api.get(path), [200]));
      if (items.length > perPage) throw new TrackerError("BAD_ANSWER", "GitHub gave more issues than the page size asked for");
      for (const i of items) if (i.pull_request === undefined && i.state === "open") tickets.push(toTicket(i));
      // The page length is counted before pull requests are filtered out: a short page is the last one.
      if (items.length < perPage) return { tickets, truncated: false };
    }
    return { tickets, truncated: true };
  }

  async function removeLabel(ref: string, name: string): Promise<void> {
    const path = `${base}/issues/${ref}/labels/${encodeURIComponent(name)}`;
    try {
      await call(() => opts.api.send("DELETE", path), [200]);
    } catch (e) {
      // Gone already is what we wanted; any other failure is reported.
      if (!(e instanceof TrackerError && e.code === "NOT_FOUND")) throw e;
    }
  }

  async function setLabels(ref: string, have: readonly string[], add: string | undefined, remove: readonly string[]): Promise<void> {
    if (add !== undefined && !have.includes(add)) {
      await call(() => opts.api.send("POST", `${base}/issues/${ref}/labels`, { labels: [add] }), [200]);
    }
    for (const name of remove) if (name !== add && have.includes(name)) await removeLabel(ref, name);
  }

  async function transition(ref: string, to: TicketPhase): Promise<TransitionReceipt> {
    const issue = await getIssue(ref);
    const have = issue.labels.map((l) => l.name);
    const phases = Object.values(phaseLabel);
    if (to !== "done") {
      const drop = [...phases, ...(to === "needs-clarification" ? [] : opts.readyLabels)];
      await setLabels(ref, have, phaseLabel[to], drop);
      return { phase: to };
    }
    await setLabels(ref, have, undefined, [...phases, ...opts.readyLabels]);
    if (issue.state === "closed") return { phase: to, alreadyClosed: true };
    const body = { state: "closed", state_reason: "completed" };
    const closed = checkIssue(await call(() => opts.api.send("PATCH", `${base}/issues/${ref}`, body), [200]));
    // The time is GitHub's own `closed_at`, never the local clock: the Reconciler compares it with the ticket's `closed_at`.
    if (closed.state !== "closed" || typeof closed.closed_at !== "string") {
      throw new TrackerError("BAD_ANSWER", "GitHub did not confirm the close");
    }
    return { phase: to, engineClosure: { ticket: closed.html_url, at: closed.closed_at } };
  }

  async function post(ref: string, text: string): Promise<CommentReceipt> {
    guardRef(ref);
    if (text.trim() === "" || Array.from(text).length > MAX_COMMENT_CHARS) {
      throw new TrackerError("INVALID_REQUEST", "a comment is empty or over the size limit");
    }
    const made = checkCreated(await call(() => opts.api.send("POST", `${base}/issues/${ref}/comments`, { body: text }), [201]));
    return { id: made.id, at: made.created_at };
  }

  async function closure(ref: string): Promise<TicketClosure> {
    const issue = await getIssue(ref);
    if (issue.state === "open") return { open: true };
    if (typeof issue.closed_at !== "string") throw new TrackerError("BAD_ANSWER", "a closed issue came without a close time");
    const closedAt = issue.closed_at;
    let lastClosed: { created_at?: string; commit_id?: string | null } | undefined;
    for (let page = 1; page <= maxEventPages; page++) {
      const path = `${base}/issues/${ref}/events?per_page=${EVENTS_PER_PAGE}&page=${page}`;
      const events = checkEvents(await call(() => opts.api.get(path), [200]));
      for (const e of events) if (e.event === "closed") lastClosed = e;
      if (events.length < EVENTS_PER_PAGE) {
        // The close is a commit's only when that event is the one that made `closed_at`. Anything unclear reads as a person's close.
        const viaCommit = lastClosed?.created_at === closedAt && typeof lastClosed.commit_id === "string" && lastClosed.commit_id !== "";
        return { open: false, closedAt, stateReason: issue.state_reason ?? null, viaCommit };
      }
    }
    throw new TrackerError("TRUNCATED", "the ticket has more events than the page bound: the last close cannot be found");
  }

  return {
    kind: "github",
    listReady,
    async get(ref) {
      return toTicket(await getIssue(ref));
    },
    transition,
    comment: post,
    async linkPr(ref, prUrl) {
      if (!PR_URL.test(prUrl)) throw new TrackerError("INVALID_REQUEST", "the pull request link is not a plain https URL");
      return post(ref, `Kiln opened a pull request for this ticket: ${prUrl}`);
    },
    closure,
  };
}
