import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithubIssuesAdapter } from "./github-issues.ts";
import { OK, fakeApi, options } from "./test-fixtures.ts";
import type { Call } from "./test-fixtures.ts";
import { TrackerError } from "./types.ts";

const user = (login: string, type = "User") => ({ login, type });
const ev = (event: string, at: string, actor: unknown, extra: Record<string, unknown> = {}) => ({ event, created_at: at, actor, ...extra });
const graph = (over: Record<string, unknown> = {}) => ({
  data: { repository: { issue: { createdAt: "2026-12-01T10:00:00Z", lastEditedAt: null, author: { login: "alice", __typename: "User" }, editor: null, ...over } } },
});

function api(opts: { graph?: unknown; events?: unknown[] }) {
  return fakeApi((c: Call) => {
    if (c.method === "POST" && c.path === "/graphql") return OK(opts.graph ?? graph());
    if (c.path.includes("/events")) return OK(opts.events ?? []);
    return OK({});
  });
}

test("provenance reads the creation, the last body edit, every rename, and the latest label event of each ready label", async () => {
  const f = api({
    graph: graph({ lastEditedAt: "2026-12-02T09:00:00Z", editor: { login: "bob", __typename: "User" } }),
    events: [
      ev("renamed", "2026-12-03T09:00:00Z", user("carol")),
      ev("labeled", "2026-12-03T10:00:00Z", user("dave"), { label: { name: "Kiln:Ready" } }),
      ev("labeled", "2026-12-03T10:00:00Z", user("dave"), { label: { name: "bug" } }),
    ],
  });
  const p = await createGithubIssuesAdapter(options(f.api)).provenance("42");
  assert.deepEqual(p.changes, [
    { at: "2026-12-01T10:00:00Z", by: { login: "alice", person: true } },
    { at: "2026-12-02T09:00:00Z", by: { login: "bob", person: true } },
    { at: "2026-12-03T09:00:00Z", by: { login: "carol", person: true } },
  ]);
  assert.deepEqual(p.approvals, [{ label: "kiln:ready", at: "2026-12-03T10:00:00Z", by: { login: "dave", person: true } }]);
  const q = f.log[0];
  assert.equal(q?.path, "/graphql");
  assert.deepEqual((q?.body as { variables: unknown }).variables, { owner: "acme", name: "site", number: 42 });
});

test("a label that was removed is not an approval; set again, the later setter counts", async () => {
  const at = (n: number) => `2026-12-03T1${n}:00:00Z`;
  const run = async (events: unknown[]) => (await createGithubIssuesAdapter(options(api({ events }).api)).provenance("42")).approvals[0];
  const lab = (n: number, who: string) => ev("labeled", at(n), user(who), { label: { name: "kiln:ready" } });
  assert.equal(await run([lab(0, "dave"), ev("unlabeled", at(1), user("dave"), { label: { name: "kiln:ready" } })]), null);
  assert.deepEqual(await run([lab(0, "dave"), ev("unlabeled", at(1), user("dave"), { label: { name: "kiln:ready" } }), lab(2, "mallory")]), { label: "kiln:ready", at: at(2), by: { login: "mallory", person: true } });
  assert.equal(await run([]), null);
});

test("an actor is a person only if it is a user account that acted by itself: a bot, an app, a mannequin and a missing account are not", async () => {
  const run = async (events: unknown[], g?: unknown) => (await createGithubIssuesAdapter(options(api({ events, graph: g }).api)).provenance("42"));
  const label = { label: { name: "kiln:ready" } };
  const bot = await run([ev("labeled", "2026-12-03T10:00:00Z", user("renovate[bot]", "Bot"), label)]);
  assert.equal(bot.approvals[0]?.by?.person, false);
  const viaApp = await run([ev("labeled", "2026-12-03T10:00:00Z", user("dave"), { ...label, performed_via_github_app: { id: 1 } })]);
  assert.equal(viaApp.approvals[0]?.by?.person, false);
  const ghost = await run([ev("labeled", "2026-12-03T10:00:00Z", null, label)]);
  assert.equal(ghost.approvals[0]?.by, null);
  const botAuthor = await run([], graph({ author: { login: "x", __typename: "Bot" } }));
  assert.equal(botAuthor.changes[0]?.by?.person, false);
  assert.equal((await run([], graph({ author: null }))).changes[0]?.by, null);
  assert.equal((await run([], graph({ lastEditedAt: "2026-12-02T09:00:00Z", editor: null }))).changes[1]?.by, null);
});

test("provenance fails loudly: GraphQL errors, a missing issue, a broken answer, a truncated history", async () => {
  const mk = (g: unknown, events: unknown[] = []) => createGithubIssuesAdapter(options(api({ graph: g, events }).api));
  const code = async (p: Promise<unknown>) => ((await p.then(() => null, (e: unknown) => e)) as TrackerError | null)?.code;
  assert.equal(await code(mk({ data: null, errors: [{ message: "x" }] }).provenance("42")), "BAD_ANSWER");
  assert.equal(await code(mk({ data: { repository: { issue: null } } }).provenance("42")), "NOT_FOUND");
  assert.equal(await code(mk({ nope: 1 }).provenance("42")), "BAD_ANSWER");
  const full = createGithubIssuesAdapter(options(api({ events: Array.from({ length: 100 }, () => ({ event: "x" })) }).api, { maxEventPages: 2 }));
  assert.equal(await code(full.provenance("42")), "TRUNCATED");
  assert.equal(await code(mk(graph()).provenance("1/2")), "INVALID_REQUEST");
});

test("canWrite is true for admin and write only; triage, read, none, an unknown account and a bad name are false; an API failure throws", async () => {
  const run = (permission: string | number) => fakeApi(() => (typeof permission === "number" ? { status: permission, body: {} } : OK({ permission })));
  const can = async (v: string | number, login = "dave") => createGithubIssuesAdapter(options(run(v).api)).canWrite(login);
  assert.equal(await can("admin"), true);
  assert.equal(await can("write"), true);
  for (const p of ["read", "none", "triage", "maintain-ish", ""]) assert.equal(await can(p), false, p);
  assert.equal(await can(404), false);
  for (const bad of ["", "a/b", "a b", "..", "x".repeat(70)]) {
    const f = run("admin");
    assert.equal(await createGithubIssuesAdapter(options(f.api)).canWrite(bad), false, bad);
    assert.deepEqual(f.log, [], "a bad name is never placed into a path");
  }
  await assert.rejects(can(500), (e: unknown) => e instanceof TrackerError && e.code === "UNEXPECTED_STATUS");
  const f = run("write");
  await createGithubIssuesAdapter(options(f.api)).canWrite("Dave-1");
  assert.deepEqual(f.log, [{ method: "GET", path: "/repos/acme/site/collaborators/Dave-1/permission" }]);
});

const MARK = "<!-- kiln:intake abc123 -->";
const comments = (list: { body: string; user: { login: string } | null }[]) => fakeApi((c) => (c.method === "GET" ? OK(list) : OK({ id: 5, created_at: "2026-12-05T08:30:01Z" }, 201)));

test("commentOnce posts when the engine has not, and not again when its own comment with the marker exists", async () => {
  const first = comments([]);
  const r = await createGithubIssuesAdapter(options(first.api)).commentOnce("42", MARK, "hello");
  assert.deepEqual(r, { id: 5, at: "2026-12-05T08:30:01Z", posted: true });
  assert.deepEqual(first.log.map((c) => c.method), ["GET", "POST"]);
  assert.equal((first.log[1]?.body as { body: string }).body, `${MARK}\nhello`);
  const again = comments([{ body: `${MARK}\nhello`, user: { login: "KILN-app[bot]" } }]);
  assert.equal((await createGithubIssuesAdapter(options(again.api)).commentOnce("42", MARK, "hello")).posted, false);
  assert.deepEqual(again.log.map((c) => c.method), ["GET"], "nothing was posted");
});

test("a stranger's comment with the marker does not stop the engine from commenting; another marker does not either", async () => {
  const f = comments([{ body: MARK, user: { login: "mallory" } }, { body: MARK, user: null }, { body: "<!-- kiln:intake zzz -->", user: { login: "kiln-app[bot]" } }]);
  assert.equal((await createGithubIssuesAdapter(options(f.api)).commentOnce("42", MARK, "x")).posted, true);
});

test("commentOnce reads later pages, and a full last page at the bound is TRUNCATED, never 'not there'", async () => {
  const filler = Array.from({ length: 30 }, () => ({ body: "x", user: { login: "bob" } }));
  const pages = [filler, [{ body: MARK, user: { login: "kiln-app[bot]" } }]];
  const f = fakeApi(() => OK(pages.shift() ?? []));
  assert.equal((await createGithubIssuesAdapter(options(f.api)).commentOnce("42", MARK, "x")).posted, false);
  assert.equal(f.log.length, 2);
  const endless = fakeApi(() => OK(filler));
  await assert.rejects(createGithubIssuesAdapter(options(endless.api)).commentOnce("42", MARK, "x"), (e: unknown) => e instanceof TrackerError && e.code === "TRUNCATED");
  assert.equal(endless.log.length, 10);
  for (const bad of ["", "<!-- other -->", "<!-- kiln:x -->\n", "<!-- kiln:ok id with space -->", MARK + " "]) {
    await assert.rejects(createGithubIssuesAdapter(options(comments([]).api)).commentOnce("42", bad, "x"), (e: unknown) => e instanceof TrackerError && e.code === "INVALID_REQUEST", bad);
  }
});
