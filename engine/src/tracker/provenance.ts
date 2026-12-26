import { lastPageOf, scanNewestFirst } from "../doctor/pages.ts";
import { call, callWithDate, guardRef } from "./http.ts";
import type { GithubIssuesApi } from "./http.ts";
import { checkComments, checkEvents, checkGraphIssue, checkGraphTimeline, checkPermission } from "./schemas.ts";
import type { GithubActor, GithubEvent, GraphActor, TimelineNode } from "./schemas.ts";
import { TrackerError } from "./types.ts";
import type { Actor, Approval, Change, CommentOnceReceipt, CommentReceipt, TicketProvenance } from "./types.ts";

export type Ctx = { api: GithubIssuesApi; owner: string; repo: string; base: string; maxEventPages: number; engineLogin: string };

export const EVENTS_PER_PAGE = 100;
const COMMENTS_PER_PAGE = 100;
/** Pages of the newest comments searched for the engine's marker (the first request, which learns the last page, is one of them). */
export const COMMENT_PAGE_BOUND = 20;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]|\[bot\]){0,60}$/;
const SINCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MARKER = /^<!-- kiln:[a-z-]{1,20}(?: [A-Za-z0-9._-]{1,64})? -->$/;

async function eventsPage(ctx: Ctx, ref: string, page: number): Promise<{ items: GithubEvent[]; link: string | undefined }> {
  const path = `${ctx.base}/issues/${ref}/events?per_page=${EVENTS_PER_PAGE}&page=${page}`;
  const { body, link } = await callWithDate(() => ctx.api.get(path), [200]);
  return { items: checkEvents(body), link };
}

/**
 * Every event of a ticket, oldest first, or `flooded` when the list is longer than the page bound. A partial history is never an
 * answer. The first page says how long the list is (`Link`, rel="last"): a list that is too long is not read page by page, because
 * strangers make events too (a mention, a reference, a subscription) and the pages would be spent on them.
 */
async function readEvents(ctx: Ctx, ref: string): Promise<{ events: GithubEvent[] } | { flooded: number }> {
  const first = await eventsPage(ctx, ref, 1);
  const lastPage = lastPageOf(first.link, 1);
  if (lastPage > ctx.maxEventPages) return { flooded: lastPage };
  const all: GithubEvent[] = [...first.items];
  if (first.items.length < EVENTS_PER_PAGE) return { events: all };
  for (let page = 2; page <= ctx.maxEventPages; page++) {
    const { items } = await eventsPage(ctx, ref, page);
    all.push(...items);
    if (items.length < EVENTS_PER_PAGE) return { events: all };
  }
  throw new TrackerError("TRUNCATED", "the ticket has more events than the page bound: its history cannot be read in full");
}

/**
 * The newest `closed` event of a ticket, read from the newest page back: a ticket with thousands of events of strangers still gives
 * its close. None found in the pages searched is TRUNCATED, never "closed by a person": that reading would cancel a task whose close was a merge.
 * A ticket that has no `closed` event at all (the list was read to its first page) gives undefined.
 */
export async function lastClosedEvent(ctx: Ctx, ref: string): Promise<GithubEvent | undefined> {
  guardRef(ref);
  const r = await scanNewestFirst((page) => eventsPage(ctx, ref, page), (items) => [...items].reverse().find((e) => e.event === "closed"), ctx.maxEventPages, EVENTS_PER_PAGE);
  if (r.found === undefined && !r.exhausted) throw new TrackerError("TRUNCATED", "the close of the ticket is not among its newest events: who closed it cannot be told");
  return r.found;
}

/** A person is a user account that acted by itself: a bot, an app, a deleted account or a missing actor is not. */
const restActor = (a: GithubActor | undefined, viaApp: unknown): Actor | null =>
  a === null || a === undefined ? null : { login: a.login, person: a.type === "User" && (viaApp === null || viaApp === undefined) };
const graphActor = (a: GraphActor): Actor | null => (a === null ? null : { login: a.login, person: a.__typename === "User" });

const QUERY = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){createdAt lastEditedAt author{login __typename} editor{login __typename}}}}";

/** What decides trust, from either source: when it happened, who did it, and for a label event which label. */
type Deciding = { kind: "renamed" | "labeled" | "unlabeled"; at: string; by: Actor | null; label?: string; id?: string };

const TIMELINE = "query($owner:String!,$name:String!,$number:Int!,$before:String){repository(owner:$owner,name:$name){issue(number:$number){timelineItems(last:100,before:$before,itemTypes:[LABELED_EVENT,UNLABELED_EVENT,RENAMED_TITLE_EVENT]){pageInfo{hasPreviousPage startCursor} nodes{__typename ... on LabeledEvent{id createdAt actor{login __typename} label{name}} ... on UnlabeledEvent{id createdAt actor{login __typename} label{name}} ... on RenamedTitleEvent{id createdAt actor{login __typename}}}}}}}";
const KIND: Readonly<Record<TimelineNode["__typename"], Deciding["kind"]>> = { LabeledEvent: "labeled", UnlabeledEvent: "unlabeled", RenamedTitleEvent: "renamed" };

/**
 * The events that decide trust, newest first, for a ticket whose full event list is too long to read: GraphQL `timelineItems` filtered
 * by `itemTypes`, so a mention, a reference or a subscription of a stranger is not in the list at all, and a stranger cannot make the
 * kinds that are (a label or a rename needs triage rights). Stops as soon as the newest event of every ready label and the newest rename
 * are in hand (nothing older can change the answer), or at the page bound: then TRUNCATED, and the ticket stays untrusted.
 * Not in this answer: `performed_via_github_app` (REST only). `verifiedPersons` below settles it for the events that could give trust.
 */
async function decidingEvents(ctx: Ctx, ref: string, wanted: ReadonlySet<string>): Promise<Deciding[]> {
  const out: Deciding[] = [];
  const seen = new Set<string>();
  let renamed = false;
  let before: string | null = null;
  for (let n = 0; n < ctx.maxEventPages; n++) {
    const vars = { owner: ctx.owner, name: ctx.repo, number: Number(ref), before };
    const body = checkGraphTimeline(await call(() => ctx.api.send("POST", "/graphql", { query: TIMELINE, variables: vars }), [200]));
    if (body.errors !== undefined) throw new TrackerError("BAD_ANSWER", "GitHub's timeline query returned errors");
    const issue = body.data?.repository?.issue;
    if (issue === null || issue === undefined) throw new TrackerError("NOT_FOUND", "the ticket does not exist for this token");
    const { nodes, pageInfo } = issue.timelineItems;
    for (const node of [...nodes].reverse()) {
      const kind = KIND[node.__typename];
      const label = node.label?.name.toLowerCase();
      if (kind === "renamed") renamed = true;
      else if (label === undefined || !wanted.has(label)) continue;
      else seen.add(label);
      out.push({ kind, at: node.createdAt, id: node.id, by: graphActor(node.actor), ...(label === undefined ? {} : { label }) });
    }
    if (!pageInfo.hasPreviousPage || pageInfo.startCursor === null) return out;
    if (renamed && seen.size === wanted.size) return out;
    before = pageInfo.startCursor;
  }
  throw new TrackerError("TRUNCATED", "the ticket has more deciding events than the page bound: its history cannot be read in full");
}

/**
 * The REST event whose `node_id` is `id` (GraphQL `id` and REST `node_id` are the same global node ID: GitHub's "Using global node IDs"
 * guide). REST lists the events oldest first, so a binary search over the pages by `created_at` finds the page in log2(pages) requests;
 * events of the same second can spill over a page border, so the pages after it are read while they still start at that second.
 * Not found, or found twice: TRUNCATED (the ticket is not trusted, and the person is told with this reason).
 */
async function restEventById(ctx: Ctx, ref: string, lastPage: number, id: string, at: string): Promise<GithubEvent> {
  const target = Date.parse(at);
  const cache = new Map<number, GithubEvent[]>();
  const page = async (n: number): Promise<GithubEvent[]> => {
    const hit = cache.get(n);
    if (hit !== undefined) return hit;
    const { items } = await eventsPage(ctx, ref, n);
    cache.set(n, items);
    return items;
  };
  let lo = 1;
  let hi = lastPage;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const newest = (await page(mid)).at(-1)?.created_at;
    if (newest === undefined || Date.parse(newest) >= target) hi = mid;
    else lo = mid + 1;
  }
  const found: GithubEvent[] = [];
  for (let n = lo; n <= lastPage && n < lo + 3; n++) {
    const items = await page(n);
    found.push(...items.filter((e) => e.node_id === id));
    const first = items[0]?.created_at;
    if (items.length < EVENTS_PER_PAGE || (first !== undefined && Date.parse(first) > target)) break;
  }
  if (found.length !== 1) throw new TrackerError("TRUNCATED", "the deciding event of a long ticket cannot be matched to its event in the REST list: its trust cannot be judged");
  return found[0]!;
}

/**
 * Trust is the same on both paths. GraphQL cannot say `performed_via_github_app`, so an event that GraphQL calls a user's and that
 * could give trust (the newest `labeled` of each ready label, and the newest renames) is read again in REST and judged by `restActor`.
 * An event that GraphQL does not call a user's is no person on REST either, and is not read again.
 */
async function verifiedPersons(ctx: Ctx, ref: string, lastPage: number, newestFirst: Deciding[], want: ReadonlySet<string>): Promise<Deciding[]> {
  const newestRename = newestFirst.find((e) => e.kind === "renamed")?.at;
  const labelled = new Set<string>();
  const out: Deciding[] = [];
  for (const e of newestFirst) {
    const firstOfLabel = e.label !== undefined && want.has(e.label) && !labelled.has(e.label);
    if (firstOfLabel) labelled.add(e.label!);
    const decides = (e.kind === "labeled" && firstOfLabel) || (e.kind === "renamed" && e.at === newestRename);
    if (!decides || e.by === null || !e.by.person || e.id === undefined) { out.push(e); continue; }
    const rest = await restEventById(ctx, ref, lastPage, e.id, e.at);
    out.push({ ...e, by: restActor(rest.actor, rest.performed_via_github_app) });
  }
  return out;
}

const ofRest = (e: GithubEvent): Deciding | undefined => {
  if (e.created_at === undefined || (e.event !== "renamed" && e.event !== "labeled" && e.event !== "unlabeled")) return undefined;
  return { kind: e.event, at: e.created_at, by: restActor(e.actor, e.performed_via_github_app), ...(e.label === undefined ? {} : { label: e.label.name.toLowerCase() }) };
};

/**
 * Who wrote the current text, and who set each ready label, from GitHub's own history (GraphQL `createdAt`, `author`,
 * `lastEditedAt`, `editor` for the body; REST `renamed` events for the title; REST `labeled` and `unlabeled` events with
 * their actors). Needs `Issues: read` only. A label that was removed after it was set is not approved.
 * A ticket with more events than the page bound (strangers make events too) is read through the filtered GraphQL list instead
 * (`decidingEvents`) and the events that could give trust are judged again from REST (`verifiedPersons`), so trust is the same on both
 * paths; the older renames are left out when they cannot change the answer.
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
  const want = new Map(readyLabels.map((l) => [l.toLowerCase(), l]));
  const read = await readEvents(ctx, ref);
  // Newest first from GraphQL: the latest event of a label is the first seen. Oldest first from REST: the last one seen.
  const wantSet = new Set(want.keys());
  const events = "flooded" in read ? (await verifiedPersons(ctx, ref, read.flooded, await decidingEvents(ctx, ref, wantSet), wantSet)).reverse() : read.events.flatMap((e) => ofRest(e) ?? []);
  const latest = new Map<string, Approval>();
  for (const e of events) {
    if (e.kind === "renamed") changes.push({ at: e.at, by: e.by });
    const key = e.label;
    if (key === undefined || !want.has(key)) continue;
    if (e.kind === "labeled") latest.set(key, { label: want.get(key) ?? key, at: e.at, by: e.by });
    if (e.kind === "unlabeled") latest.set(key, null);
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

/**
 * Posts `text` unless the engine's own comment with `marker` is there. The comments of an issue come oldest first (the endpoint has no
 * sort order), so a stranger who writes hundreds of them would push the engine's out of the first pages: the list is read from its
 * newest page back (`scanNewestFirst`, at most COMMENT_PAGE_BOUND pages of 100). A marker beyond that is not looked for any more:
 * the engine writes its comment again. Worst case a ticket gets the same comment twice, and nothing stops for good.
 */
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
  const read = async (page: number) => {
    const path = `${ctx.base}/issues/${ref}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}${since === undefined ? "" : `&since=${since}`}`;
    const { body, link } = await callWithDate(() => ctx.api.get(path), [200]);
    return { items: checkComments(body), link };
  };
  const found = await scanNewestFirst(read, (list) => list.find((c) => c.user?.login.toLowerCase() === mine && (c.body ?? "").includes(marker)), COMMENT_PAGE_BOUND, COMMENTS_PER_PAGE);
  if (found.found !== undefined) return { id: found.found.id ?? 0, at: "", posted: false };
  const made = await post(ref, text.includes(marker) ? text : `${marker}\n${text}`);
  return { ...made, posted: true };
}
