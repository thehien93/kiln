import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#213, lesson AU): every list the engine reads from a tracker or a forge with a page limit is named here, with who can
// fill it and what the engine does at the limit. A list that strangers can fill must not decide anything by being read to its end.
// Each list is named by its SITE: the text of the request path up to `per_page=` (`${...}` written `{}`), or `timelineItems(` and its first argument.
// A new list without an entry is red; so is an entry without a list; so is one list swapped for another in the same file.
const ROOT = new URL("../../../", import.meta.url).pathname;
const DIRS = ["engine/src/tracker", "engine/src/pr", "engine/src/reconciler"];
const REST_LIST = /[`"']([^`"']*)per_page=/g;
const GRAPH_LIST = /timelineItems\([^,)]*/g;

type Entry = { file: string; site: string; list: string; filledBy: string; atTheLimit: string };
export const LISTS: readonly Entry[] = [
  { file: "engine/src/tracker/github-issues.ts", site: "{}/issues?state=open&labels={}&", list: "listReady: the open issues that carry the ready label", filledBy: "people who can label a ticket (write access)", atTheLimit: "the answer says `truncated: true`; the first tickets are intaken, the rest next time" },
  { file: "engine/src/tracker/github-issues.ts", site: "{}/issues/{}/comments?", list: "serverTime: one comment, only to read the Date header", filledBy: "nobody: it reads one item and uses no body", atTheLimit: "not a list: per_page=1" },
  { file: "engine/src/tracker/provenance.ts", site: "{}/issues/{}/events?", list: "issue events, REST: first page, to see where the list ends", filledBy: "anyone who can mention, reference or subscribe on a public repo", atTheLimit: "a list longer than the page bound goes to the filtered timeline below; the first page is never the decision" },
  { file: "engine/src/tracker/provenance.ts", site: "{}/issues/{}/comments?", list: "issue comments of commentOnceOf, newest first", filledBy: "anyone who can comment", atTheLimit: "after COMMENT_PAGE_BOUND requests the comment is written (twice in the worst case); never refused; an id in the store ends all reads" },
  { file: "engine/src/tracker/provenance.ts", site: "timelineItems(last:100", list: "GraphQL timelineItems of renamed, labeled and unlabeled events, newest first", filledBy: "people who can rename or label (write access), not strangers", atTheLimit: "TRUNCATED: the ticket stays not trusted and its person is told once with the reason" },
  { file: "engine/src/pr/client.ts", site: "/repos/{}/pulls?head={}&state=all&", list: "listByBranch: the pull requests of a head branch", filledBy: "anyone who can open a fork pull request with this branch name (filtered by the head repository)", atTheLimit: "BAD_ANSWER: the branch is not decided on a partial list" },
  { file: "engine/src/pr/client.ts", site: "/repos/{}/issues/{}/comments?", list: "pull request comments of the engine's marker", filledBy: "anyone who can comment on a public repo", atTheLimit: "10 pages, then BAD_ANSWER and nothing is posted; #204 replaces the loop with the newest-first read of doctor/pages.ts, then the limit writes the comment again" },
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && !/(testkit|test-fixtures|fake-net)\.ts$/.test(e.name) ? [p] : [];
  });
}
/** The sites of the lists a text reads. */
export function sitesOf(text: string): string[] {
  return [...[...text.matchAll(REST_LIST)].map((m) => m[1]!.replace(/\$\{[^}]*\}/g, "{}")), ...(text.match(GRAPH_LIST) ?? [])];
}
const key = (file: string, site: string): string => `${file} :: ${site}`;
export function problems(found: ReadonlyMap<string, readonly string[]>, entries: readonly Entry[]): string[] {
  const out: string[] = [];
  const have = entries.map((e) => key(e.file, e.site));
  const read = [...found].flatMap(([file, sites]) => sites.map((s) => key(file, s)));
  for (const k of new Set(read)) if (read.filter((x) => x === k).length !== have.filter((x) => x === k).length) out.push(`${k}: read ${read.filter((x) => x === k).length} time(s), ${have.filter((x) => x === k).length} in the table`);
  for (const k of new Set(have)) if (!read.includes(k)) out.push(`${k}: in the table, not read`);
  for (const e of entries) if ([e.list, e.filledBy, e.atTheLimit].some((t) => t.trim().length < 10)) out.push(`${e.file}: ${e.list}: says too little`);
  return out;
}
const sitesIn = (text: (rel: string) => string, files: readonly string[]): Map<string, string[]> =>
  new Map(files.map((f) => [f, sitesOf(text(f))] as const).filter(([, s]) => s.length > 0));

test("every list read with a page limit in the tracker, pr and reconciler directories is in the table: who fills it, and what happens at the limit", () => {
  const files = DIRS.flatMap((d) => sources(join(ROOT, d))).map((p) => relative(ROOT, p));
  assert.deepEqual(problems(sitesIn((f) => readFileSync(join(ROOT, f), "utf8"), files), LISTS), []);
});

test("the detector sees a new list, a removed list, one list swapped for another in the same file, and an empty description", () => {
  const text = (rel: string): string => ({ "a.ts": "get(`${base}/x/${n}/events?per_page=100&page=1`); get(`/y?per_page=1`)", "b.ts": "timelineItems(last:100,before:$b)" })[rel] ?? "";
  const found = sitesIn(text, ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual([...found], [["a.ts", ["{}/x/{}/events?", "/y?"]], ["b.ts", ["timelineItems(last:100"]]]);
  const full = (file: string, site: string): Entry => ({ file, site, list: "a list of things", filledBy: "somebody with access", atTheLimit: "it is cut and said so" });
  const all = [full("a.ts", "{}/x/{}/events?"), full("a.ts", "/y?"), full("b.ts", "timelineItems(last:100")];
  assert.deepEqual(problems(found, all), []);
  assert.match(problems(found, all.slice(1)).join(), /events\?: read 1 time\(s\), 0 in the table/);
  assert.match(problems(found, [...all, full("c.ts", "/z?")]).join(), /c\.ts :: \/z\?: in the table, not read/);
  assert.match(problems(found, [full("a.ts", "{}/x/{}/comments?"), ...all.slice(1)]).join(), /comments\?: in the table, not read/, "a swapped list is red though the count per file is the same");
  assert.match(problems(found, [{ ...all[0]!, atTheLimit: "" }, ...all.slice(1)]).join(), /says too little/);
});
