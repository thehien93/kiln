import { createHash } from "node:crypto";
import { call, callWithDate, config, githubTime, guardRef } from "./http.ts";
import type { GithubIssuesApi } from "./http.ts";
import type { Ctx } from "./provenance.ts";
import { canWriteOf, commentOnceOf, fetchEvents, listCommentsOf, provenanceOf } from "./provenance.ts";
import { checkComments, checkCreated, checkIssue, checkIssueList } from "./schemas.ts";
import type { GithubIssue } from "./schemas.ts";
import { TrackerError } from "./types.ts";
import type {
  CommentOnceOptions,
  CommentOnceReceipt,
  CommentReceipt,
  ListCommentsResult,
  ListReadyResult,
  TicketClosure,
  TicketPhase,
  TrackerAdapter,
  TicketProvenance,
  TrackerTicket,
  TransitionReceipt,
} from "./types.ts";

export interface GithubIssuesOptions {
  api: GithubIssuesApi;
  owner: string;
  repo: string;
  /** `tracker.query.labels` of project.yaml: a ticket is ready when it is open and carries all of them. */
  readyLabels: readonly string[];
  /** `tracker.states` of project.yaml. `done` is always "closed" for GitHub. */
  states: { claimed: string; review: string; blocked: string; done?: string };
  /** Login of the account the engine's token acts as (for an App: `<name>[bot]`). Its comments and closes are the engine's own. */
  engineLogin: string;
  needsClarificationLabel?: string;
  /** Issues per page. Small on purpose: 100 bodies of 64 KiB would pass the 1 MiB answer cap of the client. */
  perPage?: number;
  maxPages?: number;
  maxEventPages?: number;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,49}$/;
const PR_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~\-/]{1,300}$/;
export const MAX_COMMENT_CHARS = 10_000;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]|\[bot\]){0,60}$/;


type Settings = {
  perPage: number;
  maxPages: number;
  maxEventPages: number;
  ncLabel: string;
};

function validateOptions(opts: GithubIssuesOptions): Settings {
  const s: Settings = {
    perPage: opts.perPage ?? 30,
    maxPages: opts.maxPages ?? 5,
    maxEventPages: opts.maxEventPages ?? 10,
    ncLabel: opts.needsClarificationLabel ?? "kiln:needs-clarification",
  };
  config(NAME.test(opts.owner) && opts.owner !== "." && opts.owner !== "..", "owner");
  config(NAME.test(opts.repo) && opts.repo !== "." && opts.repo !== "..", "repo");
  config(opts.readyLabels.length > 0 && opts.readyLabels.every((l) => LABEL.test(l)), "ready labels");
  config((opts.states.done ?? "closed") === "closed", "states.done (GitHub issues close)");
  for (const l of [opts.states.claimed, opts.states.review, opts.states.blocked, s.ncLabel]) config(LABEL.test(l), "state label");
  config(LOGIN.test(opts.engineLogin), "engineLogin");
  config(Number.isInteger(s.perPage) && s.perPage >= 1 && s.perPage <= 100, "perPage");
  config(Number.isInteger(s.maxPages) && s.maxPages >= 1 && s.maxPages <= 50, "maxPages");
  config(Number.isInteger(s.maxEventPages) && s.maxEventPages >= 1 && s.maxEventPages <= 50, "maxEventPages");
  return s;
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

class GithubIssuesAdapter implements TrackerAdapter {
  readonly kind = "github";
  private readonly api: GithubIssuesApi;
  private readonly base: string;
  private readonly readyLabels: readonly string[];
  private readonly phaseLabel: Record<Exclude<TicketPhase, "done">, string>;
  private readonly s: Settings;
  private readonly ctx: Ctx;
  private readonly engineLogin: string;

  constructor(opts: GithubIssuesOptions) {
    this.s = validateOptions(opts);
    this.engineLogin = opts.engineLogin;
    this.api = opts.api;
    this.base = `/repos/${opts.owner}/${opts.repo}`;
    this.ctx = { api: opts.api, owner: opts.owner, repo: opts.repo, base: this.base, maxEventPages: this.s.maxEventPages, engineLogin: opts.engineLogin };
    this.readyLabels = opts.readyLabels;
    this.phaseLabel = { claimed: opts.states.claimed, review: opts.states.review, blocked: opts.states.blocked, "needs-clarification": this.s.ncLabel };
  }

  private async getIssue(ref: string): Promise<GithubIssue> {
    guardRef(ref);
    const issue = checkIssue(await call(() => this.api.get(`${this.base}/issues/${ref}`), [200]));
    // An issue number can also name a pull request: that is not a ticket.
    if (issue.pull_request !== undefined) throw new TrackerError("NOT_FOUND", "the number names a pull request, not a ticket");
    return issue;
  }

  async get(ref: string): Promise<TrackerTicket> {
    return toTicket(await this.getIssue(ref));
  }

  async listReady(): Promise<ListReadyResult> {
    const labels = encodeURIComponent(this.readyLabels.join(","));
    const tickets: TrackerTicket[] = [];
    const { perPage, maxPages } = this.s;
    for (let page = 1; page <= maxPages; page++) {
      const path = `${this.base}/issues?state=open&labels=${labels}&per_page=${perPage}&page=${page}`;
      const items = checkIssueList(await call(() => this.api.get(path), [200]));
      if (items.length > perPage) throw new TrackerError("BAD_ANSWER", "GitHub gave more issues than the page size asked for");
      for (const i of items) if (i.pull_request === undefined && i.state === "open") tickets.push(toTicket(i));
      // The page length is counted before pull requests are filtered out: a short page is the last one.
      if (items.length < perPage) return { tickets, truncated: false };
    }
    return { tickets, truncated: true };
  }

  private async removeLabel(ref: string, name: string): Promise<void> {
    const path = `${this.base}/issues/${ref}/labels/${encodeURIComponent(name)}`;
    try {
      await call(() => this.api.send("DELETE", path), [200, 204]);
    } catch (e) {
      // Gone already is what we wanted; any other failure is reported.
      if (!(e instanceof TrackerError && e.code === "NOT_FOUND")) throw e;
    }
  }

  private async setLabels(ref: string, have: readonly string[], add: string | undefined, remove: readonly string[]): Promise<void> {
    if (add !== undefined && !have.includes(add)) {
      await call(() => this.api.send("POST", `${this.base}/issues/${ref}/labels`, { labels: [add] }), [200]);
    }
    for (const name of remove) if (name !== add && have.includes(name)) await this.removeLabel(ref, name);
  }

  async transition(ref: string, to: TicketPhase): Promise<TransitionReceipt> {
    const issue = await this.getIssue(ref);
    const have = issue.labels.map((l) => l.name);
    const phases = Object.values(this.phaseLabel);
    if (to !== "done") {
      const drop = [...phases, ...(to === "needs-clarification" ? [] : this.readyLabels)];
      await this.setLabels(ref, have, this.phaseLabel[to], drop);
      return { phase: to };
    }
    await this.setLabels(ref, have, undefined, [...phases, ...this.readyLabels]);
    if (issue.state === "closed") return { phase: to, alreadyClosed: true };
    await call(() => this.api.send("PATCH", `${this.base}/issues/${ref}`, { state: "closed", state_reason: "completed" }), [200]);
    // Read the result back instead of trusting the PATCH answer: the close is the engine's only when GitHub says the
    // engine's own login closed it. A person who closed the ticket between our read and our write is not recorded as us.
    const after = checkIssue(await call(() => this.api.get(`${this.base}/issues/${ref}`), [200]));
    if (after.state !== "closed" || typeof after.closed_at !== "string") throw new TrackerError("BAD_ANSWER", "GitHub did not confirm the close");
    if (after.closed_by?.login.toLowerCase() !== this.engineLogin.toLowerCase()) return { phase: to, alreadyClosed: true };
    return { phase: to, engineClosure: { ticket: after.html_url, at: after.closed_at } };
  }

  async comment(ref: string, text: string): Promise<CommentReceipt> {
    guardRef(ref);
    if (text.trim() === "" || Array.from(text).length > MAX_COMMENT_CHARS) {
      throw new TrackerError("INVALID_REQUEST", "a comment is empty or over the size limit");
    }
    const made = checkCreated(await call(() => this.api.send("POST", `${this.base}/issues/${ref}/comments`, { body: text }), [201]));
    return { id: made.id, at: made.created_at };
  }

  async linkPr(ref: string, prUrl: string): Promise<CommentReceipt> {
    if (!PR_URL.test(prUrl)) throw new TrackerError("INVALID_REQUEST", "the pull request link is not a plain https URL");
    const id = createHash("sha256").update(prUrl).digest("hex").slice(0, 16);
    const text = `Kiln opened a pull request for this ticket: ${prUrl}`;
    const r = await this.commentOnce(ref, `<!-- kiln:pr-link ${id} -->`, text);
    return { id: r.id, at: r.at };
  }

  async closure(ref: string): Promise<TicketClosure> {
    const issue = await this.getIssue(ref);
    if (issue.state === "open") return { open: true };
    if (typeof issue.closed_at !== "string") throw new TrackerError("BAD_ANSWER", "a closed issue came without a close time");
    const closedAt = issue.closed_at;
    const events = await fetchEvents(this.ctx, ref);
    const lastClosed = events.filter((e) => e.event === "closed").at(-1);
    // The close is a commit's only when that event is the one that made `closed_at`. Anything unclear reads as a person's close.
    const viaCommit = lastClosed?.created_at === closedAt && typeof lastClosed.commit_id === "string" && lastClosed.commit_id !== "";
    const by = issue.closed_by;
    const closedBy = by === null || by === undefined ? null : { login: by.login, person: by.type === "User" };
    return { open: false, closedAt, stateReason: issue.state_reason ?? null, viaCommit, closedBy };
  }

  provenance(ref: string): Promise<TicketProvenance> {
    return provenanceOf(this.ctx, ref, this.readyLabels);
  }

  canWrite(login: string): Promise<boolean> {
    return canWriteOf(this.ctx, login);
  }

  listComments(ref: string): Promise<ListCommentsResult> {
    return listCommentsOf(this.ctx, ref);
  }

  async serverTime(ref: string): Promise<string> {
    guardRef(ref);
    const { body, date } = await callWithDate(() => this.api.get(`${this.base}/issues/${ref}/comments?per_page=1&page=1`), [200]);
    checkComments(body);
    return githubTime(date);
  }

  commentOnce(ref: string, marker: string, text: string, opts: CommentOnceOptions = {}): Promise<CommentOnceReceipt> {
    return commentOnceOf(this.ctx, ref, marker, text, (r, t) => this.comment(r, t), opts.since);
  }
}

export function createGithubIssuesAdapter(opts: GithubIssuesOptions): TrackerAdapter {
  return new GithubIssuesAdapter(opts);
}
