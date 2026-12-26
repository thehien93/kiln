import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#213, lesson AU): every list the engine reads from a tracker or a forge with a page limit is named here, with who can
// fill it and what the engine does at the limit. A list that strangers can fill must not decide anything by being read to its end.
// A new list (a `per_page=` or a GraphQL `timelineItems(` in these directories) without an entry is red; so is an entry without a list.
const ROOT = new URL("../../../", import.meta.url).pathname;
const DIRS = ["engine/src/tracker", "engine/src/pr", "engine/src/reconciler"];
const LIST = /per_page=|timelineItems\(/g;

type Entry = { file: string; list: string; filledBy: string; atTheLimit: string };
export const LISTS: readonly Entry[] = [
  { file: "engine/src/tracker/github-issues.ts", list: "listReady: the open issues that carry the ready label", filledBy: "people who can label a ticket (write access)", atTheLimit: "the answer says `truncated: true`; the first tickets are intaken, the rest next time" },
  { file: "engine/src/tracker/github-issues.ts", list: "serverTime: one comment, only to read the Date header", filledBy: "nobody: it reads one item and uses no body", atTheLimit: "not a list: per_page=1" },
  { file: "engine/src/tracker/provenance.ts", list: "issue events, REST: first page, to see where the list ends", filledBy: "anyone who can mention, reference or subscribe on a public repo", atTheLimit: "a list longer than the page bound goes to the filtered timeline below; the first page is never the decision" },
  { file: "engine/src/tracker/provenance.ts", list: "issue comments of commentOnceOf, newest first", filledBy: "anyone who can comment", atTheLimit: "after COMMENT_PAGE_BOUND requests the comment is written (twice in the worst case); never refused; an id in the store ends all reads" },
  { file: "engine/src/tracker/provenance.ts", list: "GraphQL timelineItems of renamed, labeled and unlabeled events, newest first", filledBy: "people who can rename or label (write access), not strangers", atTheLimit: "TRUNCATED: the ticket stays not trusted and its person is told once with the reason" },
  { file: "engine/src/pr/client.ts", list: "listByBranch: the pull requests of a head branch", filledBy: "anyone who can open a fork pull request with this branch name (filtered by the head repository)", atTheLimit: "BAD_ANSWER: the branch is not decided on a partial list" },
  { file: "engine/src/pr/client.ts", list: "pull request comments of the engine's marker", filledBy: "anyone who can comment on a public repo", atTheLimit: "10 pages, then BAD_ANSWER and nothing is posted; #204 replaces the loop with the newest-first read of doctor/pages.ts, then the limit writes the comment again" },
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && !/(testkit|test-fixtures|fake-net)\.ts$/.test(e.name) ? [p] : [];
  });
}
/** How many page-limited lists each file reads, and the entries that name each file with a complete description. */
export function problems(counts: ReadonlyMap<string, number>, entries: readonly Entry[]): string[] {
  const out: string[] = [];
  for (const [file, n] of counts) {
    const have = entries.filter((e) => e.file === file).length;
    if (have !== n) out.push(`${file}: ${n} list(s) read, ${have} in the table`);
  }
  for (const e of entries) {
    if (!counts.has(e.file)) out.push(`${e.file}: in the table, no list read`);
    if ([e.list, e.filledBy, e.atTheLimit].some((t) => t.trim().length < 10)) out.push(`${e.file}: ${e.list}: says too little`);
  }
  return out;
}
const countsOf = (text: (rel: string) => string, files: readonly string[]): Map<string, number> =>
  new Map(files.map((f) => [f, (text(f).match(LIST) ?? []).length] as const).filter(([, n]) => n > 0));

test("every list read with a page limit in the tracker, pr and reconciler directories is in the table: who fills it, and what happens at the limit", () => {
  const files = DIRS.flatMap((d) => sources(join(ROOT, d))).map((p) => relative(ROOT, p));
  assert.deepEqual(problems(countsOf((f) => readFileSync(join(ROOT, f), "utf8"), files), LISTS), []);
});

test("the detector sees a new list, a removed list and an empty description", () => {
  const text = (rel: string): string => ({ "a.ts": "get(`/x?per_page=100&page=1`); get(`/y?per_page=1`)", "b.ts": "timelineItems(last:100)" })[rel] ?? "";
  const counts = countsOf(text, ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual([...counts], [["a.ts", 2], ["b.ts", 1]]);
  const full = (file: string): Entry => ({ file, list: "a list of things", filledBy: "somebody with access", atTheLimit: "it is cut and said so" });
  assert.deepEqual(problems(counts, [full("a.ts"), full("a.ts"), full("b.ts")]), []);
  assert.match(problems(counts, [full("a.ts"), full("b.ts")]).join(), /a\.ts: 2 list\(s\) read, 1 in the table/);
  assert.match(problems(counts, [full("a.ts"), full("a.ts"), full("b.ts"), full("c.ts")]).join(), /c\.ts: in the table, no list read/);
  assert.match(problems(counts, [full("a.ts"), full("a.ts"), { ...full("b.ts"), atTheLimit: "" }]).join(), /says too little/);
});
