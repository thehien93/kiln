import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithubClient } from "../doctor/github.ts";
import { createPrClient } from "./client.ts";
import { PR_ERROR_CLASS, PrError } from "./errors.ts";
import type { PrErrorCode } from "./errors.ts";
import type { OwnedPr, PrClient, PullRequest } from "./client.ts";
import { ENGINE, FakeGithub, REPO, TOKEN, sha } from "./test-fixtures.ts";

const BRANCH = "kiln/a-1";
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof PrError, String(e));
    assert.equal(String(e.message).includes(TOKEN), false);
    return e.code;
  }
  return "none";
};
const answering = (status: number, body: unknown) => createPrClient({ github: createGithubClient({ token: TOKEN, fetch: async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }) }), repo: REPO, engineLogins: [ENGINE], baseBranch: "main" });
const plain: PullRequest = {
  number: 1, nodeId: "n", url: "https://github.com/acme/app/pull/1", state: "open", draft: true, merged: false, mergeSha: null, mergedBy: null,
  author: ENGINE, headRef: BRANCH, headSha: sha(1), headRepo: REPO, baseRef: "main", baseRepo: REPO,
};
/** An object that looks owned but did not come from `own()`. */
const forgeOwned = (): OwnedPr => ({ ...plain }) as OwnedPr;
const own = (c: PrClient, pr: PullRequest): OwnedPr => c.own(pr, BRANCH);
const wirePr = (over: Record<string, unknown> = {}) => ({
  number: 1, user: { login: ENGINE }, node_id: "n", html_url: "https://github.com/acme/app/pull/1", state: "open", draft: true, merged_at: null, merge_commit_sha: null,
  head: { ref: BRANCH, sha: sha(1), repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } }, ...over,
});

test("every error code has a class, and the table has nothing else", () => {
  const codes: PrErrorCode[] = ["BAD_ARGUMENT", "GITHUB_REFUSED", "GITHUB_UNAVAILABLE", "OUTCOME_UNKNOWN", "BAD_ANSWER", "AMBIGUOUS_PR", "SECRET_IN_BODY", "NOT_OWNED"];
  assert.deepEqual(Object.keys(PR_ERROR_CLASS).sort(), [...codes].sort());
  for (const c of codes) assert.ok(["policy", "config", "infra"].includes(new PrError(c, "m").kind));
  assert.equal(new PrError("OUTCOME_UNKNOWN", "m").kind, "infra");
  assert.equal(new PrError("SECRET_IN_BODY", "m").kind, "policy");
  assert.equal(new PrError("BAD_ARGUMENT", "m").kind, "config");
});

test("each call hits its exact GitHub endpoint with the right method and body", async () => {
  const fake = new FakeGithub();
  const pr = fake.addPr({ headRef: BRANCH });
  const c = fake.client();
  const mine = own(c, await c.read(pr.number));
  await c.markReady(mine);
  await c.comment(mine, "hello");
  await c.close(mine);
  assert.equal(await c.branchHead(BRANCH), undefined);
  fake.branches.set(BRANCH, sha(5));
  assert.equal(await c.branchHead(BRANCH), sha(5));
  assert.deepEqual(fake.log, [
    `GET /repos/${REPO}/pulls/${pr.number}`, "POST /graphql", `POST /repos/${REPO}/issues/${pr.number}/comments`, `PATCH /repos/${REPO}/pulls/${pr.number}`,
    `GET /repos/${REPO}/git/ref/heads/kiln/a-1`, `GET /repos/${REPO}/git/ref/heads/kiln/a-1`,
  ]);
  assert.equal(pr.draft, false);
  assert.equal(pr.state, "closed");
  assert.deepEqual(fake.comments, [{ number: pr.number, body: "hello" }]);
});

test("marking ready a PR that is already ready sends nothing", async () => {
  const fake = new FakeGithub();
  const pr = fake.addPr({ headRef: BRANCH, draft: false });
  const c = fake.client();
  await c.markReady(own(c, await c.read(pr.number)));
  assert.deepEqual(fake.log, [`GET /repos/${REPO}/pulls/${pr.number}`]);
});

test("a PR created is a draft, with the head and base of the request", async () => {
  const seen: unknown[] = [];
  const c = createPrClient({
    github: createGithubClient({ token: TOKEN, fetch: async (_u, i) => (seen.push(JSON.parse(String(i?.body))), new Response(JSON.stringify(wirePr()), { status: 201 })) }),
    repo: REPO,
    engineLogins: [ENGINE],
    baseBranch: "main",
  });
  await c.createDraft({ branch: BRANCH, base: "main", title: "t", body: "b" });
  assert.deepEqual(seen, [{ title: "t", head: BRANCH, base: "main", body: "b", draft: true }]);
});

const markWith = (status: number, body: unknown) => {
  const c = answering(status, body);
  return c.markReady(c.own(plain, BRANCH));
};

test("a ready-for-review that GitHub did not do is an error, an unreadable answer is an unknown outcome", async () => {
  assert.equal(await code(markWith(200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: true } } } })), "OUTCOME_UNKNOWN");
  assert.equal(await code(markWith(200, { errors: [{ message: "x" }] })), "OUTCOME_UNKNOWN");
  assert.equal(await code(markWith(404, {})), "GITHUB_REFUSED");
});

test("answers are checked against a schema: a bad field is BAD_ANSWER and nothing from the answer is copied into the message", async () => {
  const bad: Record<string, unknown>[] = [
    { number: 0 }, { number: "1" }, { state: "merged" }, { draft: "yes" }, { merged_at: 5 }, { merge_commit_sha: "abc" },
    { head: { ref: BRANCH, sha: "short", repo: { full_name: REPO } } }, { head: { ref: "", sha: sha(1), repo: null } }, { head: null },
    { base: { ref: "main", repo: null } }, { base: { ref: "main", repo: { full_name: "no-slash" } } }, { html_url: "x".repeat(301) }, { node_id: 7 },
    { merged_by: { login: "" } }, { user: { login: "" } }, { user: "x" },
  ];
  for (const over of bad) assert.equal(await code(answering(200, wirePr(over)).read(1)), "BAD_ANSWER", JSON.stringify(over));
  assert.equal(await code(answering(200, [wirePr({ number: 0 })]).listByBranch(BRANCH)), "BAD_ANSWER");
  assert.equal(await code(answering(200, { not: "array" }).listByBranch(BRANCH)), "BAD_ANSWER");
  assert.equal(await code(answering(200, "<html>").listByBranch(BRANCH)), "GITHUB_UNAVAILABLE");
  assert.equal((await answering(200, wirePr({ merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: sha(3), merged_by: { login: "x" } })).read(1)).mergedBy, "x");
});

test("a list of 100 or more for one branch is refused, and a PR whose base is another repository is dropped", async () => {
  const hundred = Array.from({ length: 100 }, () => wirePr());
  assert.equal(await code(answering(200, hundred).listByBranch(BRANCH)), "BAD_ANSWER");
  assert.equal((await answering(200, Array.from({ length: 99 }, () => wirePr())).listByBranch(BRANCH)).length, 99);
  const other = wirePr({ base: { ref: "main", repo: { full_name: "x/y" } } });
  assert.deepEqual(await answering(200, [other]).listByBranch(BRANCH), []);
});

test("statuses: 5xx on a read is infra, on a write an unknown outcome; 401 403 429 are bounded infra; other 4xx are refusals", async () => {
  for (const [s, read, write] of [[500, "GITHUB_UNAVAILABLE", "OUTCOME_UNKNOWN"], [502, "GITHUB_UNAVAILABLE", "OUTCOME_UNKNOWN"], [401, "GITHUB_UNAVAILABLE", "GITHUB_UNAVAILABLE"], [403, "GITHUB_UNAVAILABLE", "GITHUB_UNAVAILABLE"], [429, "GITHUB_UNAVAILABLE", "GITHUB_UNAVAILABLE"], [404, "GITHUB_REFUSED", "GITHUB_REFUSED"], [422, "GITHUB_REFUSED", "GITHUB_REFUSED"]] as const) {
    const c = answering(s, {});
    const pr = c.own(plain, BRANCH);
    assert.equal(await code(c.read(1)), read, `read ${s}`);
    assert.equal(await code(c.listByBranch(BRANCH)), read, `list ${s}`);
    assert.equal(await code(c.close(pr)), write, `close ${s}`);
    assert.equal(await code(c.comment(pr, "x")), write, `comment ${s}`);
    assert.equal(await code(c.createDraft({ branch: BRANCH, base: "main", title: "t", body: "b" })), write, `create ${s}`);
    assert.equal(await code(c.markReady(pr)), write, `ready ${s}`);
  }
  assert.equal(await code(answering(500, {}).branchHead(BRANCH)), "GITHUB_UNAVAILABLE");
  assert.equal(await code(answering(200, { object: { sha: "x" } }).branchHead(BRANCH)), "BAD_ANSWER");
});

test("a network failure on a write is an unknown outcome and the write is sent once; on a read it is plain infra", async () => {
  let calls = 0;
  const net = createPrClient({ github: createGithubClient({ token: TOKEN, fetch: async () => (calls++, Promise.reject(new TypeError(`x ${TOKEN}`))) }), repo: REPO, engineLogins: [ENGINE], baseBranch: "main" });
  assert.equal(await code(net.close(net.own(plain, BRANCH))), "OUTCOME_UNKNOWN");
  assert.equal(calls, 1);
  assert.equal(await code(net.read(1)), "GITHUB_UNAVAILABLE");
  const big = createPrClient({ github: createGithubClient({ token: TOKEN, fetch: async () => new Response(`"${"x".repeat(100)}"`), maxBodyBytes: 50 }), repo: REPO, engineLogins: [ENGINE], baseBranch: "main" });
  assert.equal(await code(big.close(big.own(plain, BRANCH))), "OUTCOME_UNKNOWN", "an answer that is too large leaves a write unknown");
  assert.equal(await code(big.read(1)), "GITHUB_UNAVAILABLE");
});

test("arguments are checked before a request: repo, numbers, sizes", async () => {
  assert.throws(() => createPrClient({ github: new FakeGithub().client() as never, repo: "no-slash", engineLogins: [ENGINE], baseBranch: "main" }), PrError);
  assert.throws(() => createPrClient({ github: new FakeGithub().client() as never, repo: "a/../b", engineLogins: [ENGINE], baseBranch: "main" }), PrError);
  const fake = new FakeGithub();
  const c = fake.client();
  for (const n of [0, -1, 1.5, Number.NaN]) {
    assert.equal(await code(c.read(n)), "BAD_ARGUMENT");
  }
  const mine = c.own(plain, BRANCH);
  assert.equal(await code(c.comment(mine, "")), "BAD_ARGUMENT");
  assert.equal(await code(c.comment(mine, "x".repeat(60_001))), "BAD_ARGUMENT");
  assert.equal(await code(c.createDraft({ branch: BRANCH, base: "main", title: "", body: "b" })), "BAD_ARGUMENT");
  assert.equal(await code(c.createDraft({ branch: BRANCH, base: "main", title: "x".repeat(257), body: "b" })), "BAD_ARGUMENT");
  assert.equal(await code(c.createDraft({ branch: BRANCH, base: "main", title: "t", body: "x".repeat(65_001) })), "BAD_ARGUMENT");
  assert.deepEqual(fake.log, []);
});

test("only a PR that passed the ownership check can be closed, commented on or marked ready: otherwise no request is sent", async () => {
  const fake = new FakeGithub();
  const c = fake.client();
  const mine = fake.addPr({ headRef: BRANCH });
  const cases: [string, PullRequest][] = [
    ["a fork's PR with the same branch name", { ...plain, number: 2, headRepo: "mallory/app" }],
    ["a PR whose head repository is gone", { ...plain, number: 2, headRepo: null }],
    ["a PR into another repository", { ...plain, number: 2, baseRepo: "mallory/app" }],
    ["another branch of ours", { ...plain, number: 2, headRef: "kiln/other-9" }],
    ["a PR a person opened", { ...plain, number: 2, author: "alice" }],
    ["a PR with no known author", { ...plain, number: 2, author: null }],
    ["a PR with another base branch", { ...plain, number: 2, baseRef: "release" }],
    ["a look-alike login", { ...plain, number: 2, author: "kiln[bot]x" }],
  ];
  for (const [name, pr] of cases) {
    assert.throws(() => c.own(pr, BRANCH), (e: unknown) => e instanceof PrError && e.code === "NOT_OWNED" && e.kind === "policy", name);
  }
  // A forged value (what a JavaScript caller or a cast could make) is refused by every write, before any request.
  const forged = forgeOwned();
  for (const call of [() => c.close(forged), () => c.comment(forged, "x"), () => c.markReady(forged)]) {
    assert.equal(await code(call()), "NOT_OWNED");
  }
  // A number is no longer accepted by the type.
  // @ts-expect-error close takes an OwnedPr, not a number
  void (() => c.close(mine.number));
  assert.equal(await code(c.close(mine.number as unknown as OwnedPr)), "NOT_OWNED");
  assert.deepEqual(fake.log, [], "none of these sent a request");
  const ok = c.own(await c.read(mine.number), BRANCH);
  await c.close(ok);
  assert.equal(fake.log.length, 2);
  assert.equal(fake.prs[0]?.state, "closed");
  for (const bad of ["", "kiln/x", "-x"]) assert.throws(() => createPrClient({ github: fake.client() as never, repo: REPO, engineLogins: [ENGINE], baseBranch: bad }), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT", bad);
  assert.throws(() => c.own(plain, "main"), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT");
  assert.throws(() => createPrClient({ github: fake.client() as never, repo: REPO, engineLogins: [], baseBranch: "main" }), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT");
});

test("commentOnce posts once: a marker in a comment of the engine's login stops it, a stranger's marker does not, and a failed read posts nothing", async () => {
  const fake = new FakeGithub();
  const pr = fake.addPr({ headRef: "kiln/p-1" });
  const client = fake.client();
  const owned = client.own(await client.read(pr.number), "kiln/p-1");
  const M = "<!-- kiln:pr-close 7 -->";
  fake.comments.push({ number: pr.number, body: `${M} look`, author: "mallory" });
  assert.deepEqual(await client.commentOnce(owned, M, "hello"), { posted: true });
  assert.equal(fake.comments.filter((c) => c.body.includes(M) && c.author === undefined).length, 1);
  assert.deepEqual(await client.commentOnce(owned, M, "hello"), { posted: false });
  assert.equal(fake.comments.length, 2);
  await assert.rejects(client.commentOnce(owned, "no marker", "x"), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT");
});
