import assert from "node:assert/strict";
import { test } from "node:test";
import { PrError } from "./errors.ts";
import { ensureDraftPr } from "./ensure.ts";
import { assertTaskBranch } from "./client.ts";
import type { EnsureResult } from "./ensure.ts";
import { BASE, FakeGithub, TOKEN, REPO, sha } from "./test-fixtures.ts";

const BRANCH = "kiln/wedding-invite-142";
const LIST = `GET /repos/${REPO}/pulls?head=acme%3Akiln%2Fwedding-invite-142&state=all&per_page=100`;
const POST = `POST /repos/${REPO}/pulls`;
const REF = `GET /repos/${REPO}/git/ref/heads/kiln/wedding-invite-142`;
const VERIFIED = sha(1);
/** The branch is pushed at the verified SHA, as it is when the engine asks for a PR. */
const pushed = (fake: FakeGithub, at = VERIFIED): FakeGithub => (fake.branches.set(BRANCH, at), fake);
const input = (fake: FakeGithub) => ({ client: fake.client(), branch: BRANCH, title: "[kiln] t", body: "b", verifiedSha: VERIFIED });
function opened(r: EnsureResult) {
  assert.equal(r.kind, "opened", JSON.stringify(r));
  if (r.kind !== "opened") throw new Error("unreachable");
  return r;
}

test("without a PR it lists in all states, creates one draft, and returns the pr.opened event", async () => {
  const fake = pushed(new FakeGithub());
  const r = opened(await ensureDraftPr(input(fake)));
  assert.deepEqual(fake.log, [LIST, REF, POST]);
  assert.equal(r.created, true);
  assert.equal(fake.prs.length, 1);
  assert.equal(fake.prs[0]?.draft, true);
  assert.deepEqual(r.event, { type: "pr.opened", payload: { number: r.pr.number, url: `https://github.com/${REPO}/pull/${r.pr.number}`, headSha: sha(1) } });
});

test("a PR that exists is reused and nothing is written (crash after create, before the store write)", async () => {
  const fake = pushed(new FakeGithub());
  const first = opened(await ensureDraftPr(input(fake))); // its result is dropped, as if the engine died before the store write
  fake.log.length = 0;
  const again = opened(await ensureDraftPr(input(fake)));
  assert.deepEqual(fake.log, [LIST]);
  assert.equal(again.created, false);
  assert.equal(again.pr.number, first.pr.number);
  assert.deepEqual(again.event, first.event);
  assert.equal(fake.prs.length, 1);
});

test("an existing PR is found in every state and is not replaced: closed and merged ones are returned as they are", async () => {
  for (const over of [{ state: "closed" as const }, { state: "closed" as const, mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9) }]) {
    const fake = pushed(new FakeGithub());
    const pr = fake.addPr({ headRef: BRANCH, ...over });
    const r = await ensureDraftPr(input(fake));
    assert.deepEqual(fake.log, [LIST]);
    assert.equal(r.kind, "settled");
    assert.ok(r.kind === "settled" && r.pr.number === pr.number && r.pr.state === "closed");
    assert.equal("event" in r, false, "no pr.opened for a PR that is not open");
  }
});

test("a create whose answer is lost does not make a second PR: the engine lists and finds the first", async () => {
  const fake = pushed(new FakeGithub());
  fake.nextCreateFault = "lose-answer";
  const r = opened(await ensureDraftPr(input(fake)));
  assert.deepEqual(fake.log, [LIST, REF, POST, LIST]);
  assert.equal(r.created, false);
  assert.equal(fake.prs.length, 1);
  assert.equal(r.pr.number, fake.prs[0]?.number);
});

test("a create answered with a 502, or with a 201 nobody can read, is read back and not repeated", async () => {
  const lostAfterApply = pushed(new FakeGithub());
  lostAfterApply.nextCreateFault = "garbage-201";
  const r = opened(await ensureDraftPr(input(lostAfterApply)));
  assert.deepEqual(lostAfterApply.log, [LIST, REF, POST, LIST]);
  assert.equal(r.pr.number, lostAfterApply.prs[0]?.number);
  const notApplied = pushed(new FakeGithub());
  notApplied.nextCreateFault = "http-502";
  await assert.rejects(ensureDraftPr(input(notApplied)), (e: unknown) => e instanceof PrError && e.code === "OUTCOME_UNKNOWN" && e.kind === "infra");
  assert.deepEqual(notApplied.log, [LIST, REF, POST, LIST], "exactly one create");
  assert.equal(notApplied.prs.length, 0);
});

test("when nothing can be read back after an unknown create the error is raised, and the next call creates exactly once", async () => {
  const fake = pushed(new FakeGithub());
  fake.nextCreateFault = "fail-before";
  const err = await ensureDraftPr(input(fake)).catch((e: unknown) => e);
  assert.ok(err instanceof PrError && err.code === "OUTCOME_UNKNOWN");
  assert.equal(String(err.message).includes(TOKEN), false);
  assert.equal(fake.posts().length, 1);
  const ok = opened(await ensureDraftPr(input(fake)));
  assert.equal(ok.created, true);
  assert.equal(fake.posts().length, 2, "one failed create and one that worked");
  assert.equal(fake.prs.length, 1);
});

test("two calls at the same time make one create (in this process)", async () => {
  const fake = pushed(new FakeGithub());
  let release!: () => void;
  fake.gate = new Promise<void>((r) => (release = r));
  const a = ensureDraftPr(input(fake));
  const b = ensureDraftPr(input(fake));
  release();
  const [ra, rb] = (await Promise.all([a, b])).map(opened) as [ReturnType<typeof opened>, ReturnType<typeof opened>];
  assert.deepEqual(fake.log, [LIST, REF, POST]);
  assert.equal(ra.pr.number, rb.pr.number);
  assert.equal(fake.prs.length, 1);
});

test("two engine processes at the same time: the loser gets GitHub's 422 and takes the winner's PR", async () => {
  const fake = pushed(new FakeGithub());
  let winner: number | undefined;
  fake.afterNextList = () => {
    winner = fake.addPr({ headRef: BRANCH }).number; // the other process creates between our list and our create
  };
  const r = opened(await ensureDraftPr(input(fake)));
  assert.deepEqual(fake.log, [LIST, REF, POST, LIST]);
  assert.equal(r.created, false);
  assert.equal(r.pr.number, winner);
  assert.equal(fake.prs.length, 1);
});

test("a 422 that is not a duplicate (no commits, no branch) is raised, never retried", async () => {
  const fake = pushed(new FakeGithub());
  const post = fake.fetch;
  let posts = 0;
  fake.fetch = async (u, i) => (i?.method === "POST" ? (posts++, new Response("{}", { status: 422 })) : post(u, i));
  const err = await ensureDraftPr(input(fake)).catch((e: unknown) => e);
  assert.ok(err instanceof PrError && err.code === "GITHUB_REFUSED" && err.status === 422);
  assert.equal(posts, 1);
  assert.equal(fake.log.filter((l) => l.startsWith("GET")).length, 3, "listed, read the branch, and listed once after the 422");
});

test("a PR of a fork with the same branch name is not ours: it is ignored, ours is created", async () => {
  for (const headRepo of ["mallory/app", null]) {
    const fake = pushed(new FakeGithub());
    const foreign = fake.addPr({ headRef: BRANCH, headRepo, headSha: sha(66) });
    const r = opened(await ensureDraftPr(input(fake)));
    assert.equal(r.created, true);
    assert.notEqual(r.pr.number, foreign.number);
    assert.equal(fake.posts().length, 1);
  }
  const elsewhere = pushed(new FakeGithub());
  elsewhere.addPr({ headRef: BRANCH, headRepo: "mallory/app", baseRepo: "mallory/app" });
  assert.equal(opened(await ensureDraftPr(input(elsewhere))).created, true, "a PR inside another repository is not ours either");
  const other = pushed(new FakeGithub());
  other.addPr({ headRef: "kiln/other-1" });
  assert.equal(opened(await ensureDraftPr(input(other))).created, true, "another branch is not ours");
});

test("two PRs for one key are refused, not guessed between", async () => {
  const fake = pushed(new FakeGithub());
  fake.addPr({ headRef: BRANCH, state: "closed" });
  fake.addPr({ headRef: BRANCH });
  await assert.rejects(ensureDraftPr(input(fake)), (e: unknown) => e instanceof PrError && e.code === "AMBIGUOUS_PR" && e.kind === "policy");
  assert.equal(fake.posts().length, 0);
});

test("a branch outside kiln/ or with path tricks is refused before any request", async () => {
  for (const bad of ["main", "kiln/", "kiln/../x", "kiln/a b", "kiln/a?x=1", "kiln/a&b", "kiln/x.lock", "kiln/x.", "kiln//x", "kiln/.x", "refs/heads/kiln/x", "kiln/x\n", "kiln/a/b", "kiln/a#1", "kiln/a@v2"]) {
    assert.throws(() => assertTaskBranch(bad), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT", bad);
    const fake = pushed(new FakeGithub());
    await assert.rejects(async () => ensureDraftPr({ ...input(fake), branch: bad }), PrError);
    assert.deepEqual(fake.log, []);
  }
});

test("the branch is not on GitHub yet: head-not-pushed, no PR, no pr.opened", async () => {
  const fake = new FakeGithub(); // no branch
  const r = await ensureDraftPr(input(fake));
  assert.deepEqual(r, { kind: "head-not-pushed", verifiedSha: VERIFIED });
  assert.deepEqual(fake.log, [LIST, REF]);
});

test("the branch is at another SHA than the verified one: head-diverged, no PR is created, no pr.opened", async () => {
  const fake = pushed(new FakeGithub(), sha(2));
  const r = await ensureDraftPr(input(fake));
  assert.deepEqual(r, { kind: "head-diverged", headSha: sha(2), verifiedSha: VERIFIED });
  assert.equal(fake.posts().length, 0);
});

test("a PR that is found with a moved head is head-diverged, never pr.opened (after a crash, a person pushed)", async () => {
  const fake = pushed(new FakeGithub());
  const first = opened(await ensureDraftPr(input(fake)));
  fake.prs[0]!.headSha = sha(3); // the branch moved after the PR was created
  fake.log.length = 0;
  const r = await ensureDraftPr(input(fake));
  assert.ok(r.kind === "head-diverged" && r.pr?.number === first.pr.number && r.headSha === sha(3) && r.verifiedSha === VERIFIED);
  assert.equal("event" in r, false);
  assert.deepEqual(fake.log, [LIST]);
});

test("a PR created while the branch moves in between is judged by the head GitHub reports for it", async () => {
  const fake = pushed(new FakeGithub());
  fake.createHeadSha = sha(4); // a push lands right at the create
  const r = await ensureDraftPr(input(fake));
  assert.equal(r.kind, "head-diverged");
});

test("verifiedSha must be a full SHA", () => {
  assert.throws(() => ensureDraftPr({ ...input(new FakeGithub()), verifiedSha: "abc" }), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT");
});

test("an open PR on the task branch that a person opened (or with another base) is foreign-pr: never pr.opened, never written to", async () => {
  for (const over of [{ author: "alice" }, { author: null }, { baseRef: "release" }]) {
    const fake = pushed(new FakeGithub());
    const pr = fake.addPr({ headRef: BRANCH, ...over });
    const r = await ensureDraftPr(input(fake));
    assert.ok(r.kind === "foreign-pr" && r.pr.number === pr.number, JSON.stringify(over));
    assert.equal("event" in r, false);
    assert.deepEqual(fake.log, [LIST]);
  }
  const closed = pushed(new FakeGithub());
  closed.addPr({ headRef: BRANCH, author: "alice", state: "closed" });
  assert.equal((await ensureDraftPr(input(closed))).kind, "settled", "a closed PR is settled whoever opened it");
});

test("a person's PR that wins the race against our create is foreign-pr too", async () => {
  const fake = pushed(new FakeGithub());
  fake.afterNextList = () => void fake.addPr({ headRef: BRANCH, author: "alice" });
  const r = await ensureDraftPr(input(fake));
  assert.equal(r.kind, "foreign-pr");
  assert.equal(fake.prs.length, 1);
});
