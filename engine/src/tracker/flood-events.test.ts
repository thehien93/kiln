import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithubIssuesAdapter } from "./github-issues.ts";
import { OK, fakeApi, linkTo, options } from "./test-fixtures.ts";
import type { Call } from "./test-fixtures.ts";
import { TrackerError } from "./types.ts";

// A ticket with thousands of events of strangers (mentions, references, subscriptions). Its history is read through the filtered GraphQL list,
// and every event that could give trust is judged again from REST, so the answer is the one a short ticket gets.
const T0 = Date.parse("2026-12-02T00:00:00Z");
const stamp = (n: number): string => new Date(T0 + n * 60_000).toISOString().replace(".000Z", "Z");
const FOREIGN = ["mentioned", "subscribed", "referenced", "cross-referenced", "commented"];
type Ev = { event: string; node_id: string; created_at: string; actor: { login: string; type: string } | null; performed_via_github_app?: { id: number } | null; label?: { name: string } };
type Special = { i: number; event: "labeled" | "unlabeled" | "renamed"; who: { login: string; type: string } | null; app?: boolean; label?: string; sameSecondAs?: number };

/** `size` events, one a minute, the specials at their index; the foreign ones are from strangers. */
function history(size: number, specials: readonly Special[]): Ev[] {
  return Array.from({ length: size }, (_, n): Ev => {
    const s = specials.find((x) => x.i === n);
    if (s === undefined) return { event: FOREIGN[n % FOREIGN.length]!, node_id: `E_${n}`, created_at: stamp(n), actor: { login: `user${n % 50}`, type: "User" } };
    return {
      event: s.event, node_id: `E_${n}`, created_at: stamp(s.sameSecondAs ?? n), actor: s.who, performed_via_github_app: s.app === true ? { id: 7 } : null,
      ...(s.event === "renamed" ? {} : { label: { name: s.label ?? "kiln:ready" } }),
    };
  });
}
const KIND: Record<string, string> = { labeled: "LabeledEvent", unlabeled: "UnlabeledEvent", renamed: "RenamedTitleEvent" };
const nodeOf = (e: Ev) => ({ __typename: KIND[e.event], id: e.node_id, createdAt: e.created_at, actor: e.actor === null ? null : { login: e.actor.login, __typename: e.actor.type }, ...(e.label === undefined ? {} : { label: e.label }) });
const graph = { data: { repository: { issue: { createdAt: "2026-12-01T10:00:00Z", lastEditedAt: null, author: { login: "alice", __typename: "User" }, editor: null } } } };
const pageOf = <T>(all: readonly T[], path: string): T[] => {
  const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
  return all.slice((page - 1) * 100, page * 100);
};
const isTimeline = (c: Call): boolean => c.method === "POST" && c.path === "/graphql" && String((c.body as { query: string }).query).includes("timelineItems");

/** The filtered GraphQL list built from `truth` and the REST pages of `rest` (with `Link`; the same events unless a test lies), newest page first by cursor. */
function ghOf(truth: readonly Ev[], rest: readonly Ev[] = truth) {
  const served = truth.filter((e) => KIND[e.event] !== undefined).map(nodeOf);
  const events = rest;
  return fakeApi((c: Call) => {
    if (isTimeline(c)) {
      const before = (c.body as { variables: { before: string | null } }).variables.before;
      const end = before === null ? served.length : Number(before);
      const start = Math.max(0, end - 100);
      return OK({ data: { repository: { issue: { timelineItems: { pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) }, nodes: served.slice(start, end) } } } } });
    }
    if (c.path === "/graphql") return OK(graph);
    if (c.path.includes("/events")) return OK(pageOf(events, c.path), 200, linkTo(c.path.split("?")[0]!, Math.ceil(events.length / 100)));
    return OK({});
  });
}
const prov = (f: ReturnType<typeof fakeApi>) => createGithubIssuesAdapter(options(f.api)).provenance("42");
const user = { login: "dave", type: "User" };
const eventPages = (f: ReturnType<typeof fakeApi>): number => f.log.filter((c) => c.path.includes("/events")).length;

const CASES: readonly [string, readonly Special[]][] = [
  ["a label by a user", [{ i: 100, event: "labeled", who: user }]],
  ["a label by a bot", [{ i: 100, event: "labeled", who: { login: "x[bot]", type: "Bot" } }]],
  ["a label set by an App in the name of a user", [{ i: 100, event: "labeled", who: user, app: true }]],
  ["a label by a deleted account", [{ i: 100, event: "labeled", who: null }]],
  ["a label set and removed again", [{ i: 100, event: "labeled", who: user }, { i: 200, event: "unlabeled", who: user }]],
  ["a label removed and set again", [{ i: 100, event: "unlabeled", who: user }, { i: 150, event: "labeled", who: user }]],
  ["two labels in the same second, across a page border: the later one decides (an App)", [{ i: 99, event: "labeled", who: user }, { i: 100, event: "labeled", who: user, app: true, sameSecondAs: 99 }]],
  ["two labels in the same second, across a page border: the later one decides (a user)", [{ i: 99, event: "labeled", who: user, app: true }, { i: 100, event: "labeled", who: user, sameSecondAs: 99 }]],
  ["a rename by a user", [{ i: 100, event: "renamed", who: user }, { i: 120, event: "labeled", who: user }]],
  ["a rename by an App in the name of a user", [{ i: 100, event: "renamed", who: user, app: true }]],
  ["a rename by a deleted account", [{ i: 100, event: "renamed", who: null }]],
];

for (const [name, specials] of CASES) {
  test(`the same ticket gives the same history on both paths (${name}): 300 events by REST pages, 3000 through the filtered list`, async () => {
    const short = await prov(ghOf(history(300, specials)));
    const flooded = ghOf(history(3000, specials));
    assert.deepEqual(await prov(flooded), short);
    assert.ok(flooded.log.some(isTimeline), "the long one really went through the filtered list");
  });
}

for (const [where, i] of [["first", 0], ["in the middle", 1500], ["last", 2999]] as const) {
  test(`3000 events of strangers, the approving label ${where}: the filtered list, then its REST page is found by search in a few requests; the approval is a person`, async () => {
    const f = ghOf(history(3000, [{ i, event: "labeled", who: user }]));
    const p = await prov(f);
    assert.deepEqual(p.approvals, [{ label: "kiln:ready", at: stamp(i), by: { login: "dave", person: true } }]);
    assert.equal(f.log.filter(isTimeline).length, 1);
    assert.ok(eventPages(f) <= 1 + 7, `the pages read: ${eventPages(f)} of 30`);
  });
}

test("a label set through an App on a ticket with 3000 events is no person (a stranger chooses the long path by mentions: it must not be easier)", async () => {
  const p = await prov(ghOf(history(3000, [{ i: 1500, event: "labeled", who: user, app: true }])));
  assert.equal(p.approvals[0]?.by?.person, false);
});

test("a deciding event that REST does not list, or lists twice, is TRUNCATED: not trusted, never guessed", async () => {
  const events = history(3000, [{ i: 1500, event: "labeled", who: user }]);
  const missing = events.map((e) => (e.node_id === "E_1500" ? { ...e, node_id: "E_other" } : e));
  await assert.rejects(prov(ghOf(events, missing)), (e: unknown) => e instanceof TrackerError && e.code === "TRUNCATED");
  const twice = events.map((e) => (e.node_id === "E_1501" ? { ...e, node_id: "E_1500" } : e));
  await assert.rejects(prov(ghOf(events, twice)), (e: unknown) => e instanceof TrackerError && e.code === "TRUNCATED");
});

test("the filtered list stops reading when the newest event of every ready label and the newest rename are in hand", async () => {
  const specials: Special[] = [{ i: 2000, event: "labeled", who: user }, { i: 1999, event: "renamed", who: user }];
  for (let n = 0; n < 450; n++) specials.push({ i: n, event: "renamed", who: user });
  const f = ghOf(history(3000, specials));
  const p = await prov(f);
  assert.equal(p.approvals[0]?.by?.login, "dave");
  assert.equal(f.log.filter(isTimeline).length, 1, "ONE timeline page: nothing older can change the answer");
});

test("more deciding events than the page bound is TRUNCATED, which the caller reads as 'not trusted'; GraphQL errors are BAD_ANSWER", async () => {
  const specials: Special[] = Array.from({ length: 1200 }, (_, n) => ({ i: n, event: "renamed", who: { login: `carol${n}`, type: "User" } }));
  await assert.rejects(prov(ghOf(history(3000, specials))), (e: unknown) => e instanceof TrackerError && e.code === "TRUNCATED");
  const long = history(3000, []);
  const err = fakeApi((c) => (isTimeline(c) ? OK({ data: null, errors: [{ message: "x" }] }) : c.path === "/graphql" ? OK(graph) : OK(pageOf(long, c.path), 200, linkTo(c.path.split("?")[0]!, 30))));
  await assert.rejects(prov(err), (e: unknown) => e instanceof TrackerError && e.code === "BAD_ANSWER");
});

test("the timeline query asks only for the three kinds that decide, newest first, 100 at a time, with the id of each event", async () => {
  const f = ghOf(history(3000, [{ i: 5, event: "labeled", who: user }]));
  await prov(f);
  const q = String((f.log.find(isTimeline)?.body as { query: string }).query);
  assert.match(q, /itemTypes:\[LABELED_EVENT,UNLABELED_EVENT,RENAMED_TITLE_EVENT\]/);
  assert.match(q, /timelineItems\(last:100,before:\$before/);
  assert.match(q, /LabeledEvent\{id createdAt/);
});
