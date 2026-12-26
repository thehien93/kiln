import { call, guardRef } from "./http.ts";
import type { GithubIssuesApi } from "./http.ts";
import { checkCommentList, checkComments, checkEvents, checkGraphIssue, checkPermission } from "./schemas.ts";
import type { GithubActor, GithubEvent, GraphActor } from "./schemas.ts";
import { TrackerError } from "./types.ts";
import type { Actor, Approval, Change, CommentOnceReceipt, CommentReceipt, ListCommentsResult, TicketProvenance } from "./types.ts";

export type Ctx = { api: GithubIssuesApi; owner: string; repo: string; base: string; maxEventPages: number; engineLogin: string };

export const EVENTS_PER_PAGE = 100;
const COMMENTS_PER_PAGE = 30;
const MAX_COMMENT_PAGES = 10;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]|\[bot\]){0,60}$/;
const SINCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MARKER = /^<!-- kiln:[a-z-]{1,20}(?: [A-Za-z0-9._-]{1,64})? -->$/;

/** Every event of a ticket, oldest first. A full last page at the page bound is TRUNCATED: a partial history is never an answer. */
export async function fetchEvents(ctx: Ctx, ref: string): Promise<GithubEvent[]> {
  guardRef(ref);
  const all: GithubEvent[] = [];
  for (let page = 1; page <= ctx.maxEventPages; page++) {
    const path = `${ctx.base}/issues/${ref}/events?per_page=${EVENTS_PER_PAGE}&page=${page}`;
    const events = checkEvents(await call(() => ctx.api.get(path), [200]));
    all.push(...events);
    if (events.length < EVENTS_PER_PAGE) return all;
  }
  throw new TrackerError("TRUNCATED", "the ticket has more events than the page bound: its history cannot be read in full");
}

/** A person is a user account that acted by itself: a bot, an app, a deleted account or a missing actor is not. */
const restActor = (a: GithubActor | undefined, viaApp: unknown): Actor | null =>
  a === null || a === undefined ? null : { login: a.login, person: a.type === "User" && (viaApp === null || viaApp === undefined) };
const graphActor = (a: GraphActor): Actor | null => (a === null ? null : { login: a.login, person: a.__typename === "User" });

const QUERY = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){createdAt lastEditedAt author{login __typename} editor{login __typename}}}}";

/**
 * Who wrote the current text, and who set each ready label, from GitHub's own history (GraphQL `createdAt`, `author`,
 * `lastEditedAt`, `editor` for the body; REST `renamed` events for the title; REST `labeled` and `unlabeled` events with
 * their actors). Needs `Issues: read` only. A label that was removed after it was set is not approved.
 */
export async function provenanceOf(ctx: Ctx, ref: string, readyLabels: readonly string[]): Promise<TicketProvenance> {
  guardRef(ref);
  const vars = { owner: ctx.owner, name: ctx.repo, number: Number(ref) };
  const body = checkGraphIssue(await call(() => ctx.api.send("POST", "/graphql", { query: QUERY, variables: vars }), [200]));
  if (body.errors !== undefined) throw new TrackerError("BAD_ANSWER", "GitHub's history query returned errors");
  const issue = body.data?.repository?.issue;
  if (issue === null || issue === undefined) throw new TrackerError("NOT_FOUND", "the ticket does not exist for this token");
  const changes: Change[] = [{ at: issue.createdAt, by: graphActor(issue.author) }];
  if (issue.lastEditedAt !== null) changes.push({ at: issue.lastEditedAt, by: graphActor(issue.editor) });
  const events = await fetchEvents(ctx, ref);
  const latest = new Map<string, Approval>();
  const want = new Map(readyLabels.map((l) => [l.toLowerCase(), l]));
  for (const e of events) {
    if (e.created_at === undefined) continue;
    if (e.event === "renamed") changes.push({ at: e.created_at, by: restActor(e.actor, e.performed_via_github_app) });
    const key = e.label?.name.toLowerCase();
    if (key === undefined || !want.has(key)) continue;
    if (e.event === "labeled") latest.set(key, { label: want.get(key) ?? key, at: e.created_at, by: restActor(e.actor, e.performed_via_github_app) });
    if (e.event === "unlabeled") latest.set(key, null);
  }
  return { changes, approvals: readyLabels.map((l) => latest.get(l.toLowerCase()) ?? null) };
}

/** Write access or more, now (`maintain` is `write` in GitHub's legacy field, `triage` is `read`). An unknown account is false. */
export async function canWriteOf(ctx: Ctx, login: string): Promise<boolean> {
  if (!LOGIN.test(login)) return false;
  let body: unknown;
  try {
    body = await call(() => ctx.api.get(`${ctx.base}/collaborators/${encodeURIComponent(login)}/permission`), [200]);
  } catch (e) {
    if (e instanceof TrackerError && e.code === "NOT_FOUND") return false;
    throw e;
  }
  const { permission } = checkPermission(body);
  return permission === "admin" || permission === "write";
}

export async function commentOnceOf(
  ctx: Ctx,
  ref: string,
  marker: string,
  text: string,
  post: (ref: string, text: string) => Promise<CommentReceipt>,
  since?: string,
): Promise<CommentOnceReceipt> {
  guardRef(ref);
  if (since !== undefined && !SINCE.test(since)) throw new TrackerError("INVALID_REQUEST", "since is not an ISO time in UTC");
  if (!MARKER.test(marker)) throw new TrackerError("INVALID_REQUEST", "the comment marker is not of the form `<!-- kiln:name id -->`");
  const mine = ctx.engineLogin.toLowerCase();
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const path = `${ctx.base}/issues/${ref}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}${since === undefined ? "" : `&since=${since}`}`;
    const list = checkComments(await call(() => ctx.api.get(path), [200]));
    if (list.some((c) => c.user?.login.toLowerCase() === mine && (c.body ?? "").includes(marker))) return { id: 0, at: "", posted: false };
    if (list.length < COMMENTS_PER_PAGE) {
      const made = await post(ref, text.includes(marker) ? text : `${marker}\n${text}`);
      return { ...made, posted: true };
    }
  }
  throw new TrackerError("TRUNCATED", "the ticket has more comments than the page bound: a marker cannot be ruled out");
}

const LIST_PER_PAGE = 100;
const LIST_MAX_PAGES = 10;

/** Up to 1000 comments of a ticket, oldest first. A full last page at the bound is `truncated`: never a silent cut. */
export async function listCommentsOf(ctx: Ctx, ref: string): Promise<ListCommentsResult> {
  guardRef(ref);
  const comments: ListCommentsResult["comments"][number][] = [];
  for (let page = 1; page <= LIST_MAX_PAGES; page++) {
    const list = checkCommentList(await call(() => ctx.api.get(`${ctx.base}/issues/${ref}/comments?per_page=${LIST_PER_PAGE}&page=${page}`), [200]));
    for (const c of list) comments.push({ id: c.id, login: c.user?.login ?? null, person: c.user?.type === "User", body: c.body ?? "" });
    if (list.length < LIST_PER_PAGE) return { comments, truncated: false };
  }
  return { comments, truncated: true };
}
