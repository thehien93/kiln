import assert from "node:assert/strict";
import { test } from "node:test";
import { PrError } from "./errors.ts";
import { ensureDraftPr, taskBranch } from "./ensure.ts";
import { assertTaskBranch } from "./client.ts";
import { BASE, FakeGithub, TOKEN, REPO, sha } from "./test-fixtures.ts";

const BRANCH = "kiln/wedding-invite#142";
const LIST = `GET /repos/${REPO}/pulls?head=acme%3Akiln%2Fwedding-invite%23142&state=all&per_page=100`;
const POST = `POST /repos/${REPO}/pulls`;
const input = (fake: FakeGithub) => ({ client: fake.client(), branch: BRANCH, base: BASE, title: "[kiln] t", body: "b" });

test("without a PR it lists in all states, creates one draft, and returns the pr.opened event", async () => {
  const fake = new FakeGithub();
  const r = await ensureDraftPr(input(fake));
  assert.deepEqual(fake.log, [LIST, POST]);
  assert.equal(r.created, true);
  assert.equal(fake.prs.length, 1);
  assert.equal(fake.prs[0]?.draft, true);
  assert.deepEqual(r.event, { type: "pr.opened", payload: { number: r.pr.number, url: `https://github.com/${REPO}/pull/${r.pr.number}`, headSha: sha(1) } });
});

test("a PR that exists is reused and nothing is written (crash after create, before the store write)", async () => {
  const fake = new FakeGithub();
  const first = await ensureDraftPr(input(fake)); // its result is dropped, as if the engine died before the store write
  fake.log.length = 0;
  const again = await ensureDraftPr(input(fake));
  assert.deepEqual(fake.log, [LIST]);
  assert.equal(again.created, false);
  assert.equal(again.pr.number, first.pr.number);
  assert.deepEqual(again.event, first.event);
  assert.equal(fake.prs.length, 1);
});

test("an existing PR is found in every state and is not replaced: closed and merged ones are returned as they are", async () => {
  for (const over of [{ state: "closed" as const }, { state: "closed" as const, mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9) }]) {
    const fake = new FakeGithub();
    const pr = fake.addPr({ headRef: BRANCH, ...over });
    const r = await ensureDraftPr(input(fake));
    assert.deepEqual(fake.log, [LIST]);
    assert.equal(r.pr.number, pr.number);
    assert.equal(r.pr.state, "closed");
    assert.equal(r.created, false);
  }
});

test("a create whose answer is lost does not make a second PR: the engine lists and finds the first", async () => {
  const fake = new FakeGithub();
  fake.nextCreateFault = "lose-answer";
  const r = await ensureDraftPr(input(fake));
  assert.deepEqual(fake.log, [LIST, POST, LIST]);
  assert.equal(r.created, false);
  assert.equal(fake.prs.length, 1);
  assert.equal(r.pr.number, fake.prs[0]?.number);
});

test("a create answered with a 502, or with a 201 nobody can read, is read back and not repeated", async () => {
  const lostAfterApply = new FakeGithub();
  lostAfterApply.nextCreateFault = "garbage-201";
  const r = await ensureDraftPr(input(lostAfterApply));
  assert.deepEqual(lostAfterApply.log, [LIST, POST, LIST]);
  assert.equal(r.pr.number, lostAfterApply.prs[0]?.number);
  const notApplied = new FakeGithub();
  notApplied.nextCreateFault = "http-502";
  await assert.rejects(ensureDraftPr(input(notApplied)), (e: unknown) => e instanceof PrError && e.code === "OUTCOME_UNKNOWN" && e.kind === "infra");
  assert.deepEqual(notApplied.log, [LIST, POST, LIST], "exactly one create");
  assert.equal(notApplied.prs.length, 0);
});

test("when nothing can be read back after an unknown create the error is raised, and the next call creates exactly once", async () => {
  const fake = new FakeGithub();
  fake.nextCreateFault = "fail-before";
  const err = await ensureDraftPr(input(fake)).catch((e: unknown) => e);
  assert.ok(err instanceof PrError && err.code === "OUTCOME_UNKNOWN");
  assert.equal(String(err.message).includes(TOKEN), false);
  assert.equal(fake.posts().length, 1);
  const ok = await ensureDraftPr(input(fake));
  assert.equal(ok.created, true);
  assert.equal(fake.posts().length, 2, "one failed create and one that worked");
  assert.equal(fake.prs.length, 1);
});

test("two calls at the same time make one create (in this process)", async () => {
  const fake = new FakeGithub();
  let release!: () => void;
  fake.gate = new Promise<void>((r) => (release = r));
  const a = ensureDraftPr(input(fake));
  const b = ensureDraftPr(input(fake));
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(fake.log, [LIST, POST]);
  assert.equal(ra.pr.number, rb.pr.number);
  assert.equal(fake.prs.length, 1);
});

test("two engine processes at the same time: the loser gets GitHub's 422 and takes the winner's PR", async () => {
  const fake = new FakeGithub();
  let winner: number | undefined;
  fake.afterNextList = () => {
    winner = fake.addPr({ headRef: BRANCH }).number; // the other process creates between our list and our create
  };
  const r = await ensureDraftPr(input(fake));
  assert.deepEqual(fake.log, [LIST, POST, LIST]);
  assert.equal(r.created, false);
  assert.equal(r.pr.number, winner);
  assert.equal(fake.prs.length, 1);
});

test("a 422 that is not a duplicate (no commits, no branch) is raised, never retried", async () => {
  const fake = new FakeGithub();
  const post = fake.fetch;
  let posts = 0;
  fake.fetch = async (u, i) => (i?.method === "POST" ? (posts++, new Response("{}", { status: 422 })) : post(u, i));
  const err = await ensureDraftPr(input(fake)).catch((e: unknown) => e);
  assert.ok(err instanceof PrError && err.code === "GITHUB_REFUSED" && err.status === 422);
  assert.equal(posts, 1);
  assert.equal(fake.log.filter((l) => l.startsWith("GET")).length, 2, "listed before the create and once after the 422");
});

test("a PR of a fork with the same branch name is not ours: it is ignored, ours is created", async () => {
  for (const headRepo of ["mallory/app", null]) {
    const fake = new FakeGithub();
    const foreign = fake.addPr({ headRef: BRANCH, headRepo, headSha: sha(66) });
    const r = await ensureDraftPr(input(fake));
    assert.equal(r.created, true);
    assert.notEqual(r.pr.number, foreign.number);
    assert.equal(fake.posts().length, 1);
  }
  const elsewhere = new FakeGithub();
  elsewhere.addPr({ headRef: BRANCH, headRepo: "mallory/app", baseRepo: "mallory/app" });
  assert.equal((await ensureDraftPr(input(elsewhere))).created, true, "a PR inside another repository is not ours either");
  const other = new FakeGithub();
  other.addPr({ headRef: "kiln/other#1" });
  assert.equal((await ensureDraftPr(input(other))).created, true, "another branch is not ours");
});

test("two PRs for one key are refused, not guessed between", async () => {
  const fake = new FakeGithub();
  fake.addPr({ headRef: BRANCH, state: "closed" });
  fake.addPr({ headRef: BRANCH });
  await assert.rejects(ensureDraftPr(input(fake)), (e: unknown) => e instanceof PrError && e.code === "AMBIGUOUS_PR" && e.kind === "policy");
  assert.equal(fake.posts().length, 0);
});

test("the key is kiln/<task_id>, and kiln/<task_id>-vN from version 2", () => {
  assert.equal(taskBranch("wedding-invite#142"), "kiln/wedding-invite#142");
  assert.equal(taskBranch("wedding-invite#142@v1"), "kiln/wedding-invite#142");
  assert.equal(taskBranch("wedding-invite#142@v2"), "kiln/wedding-invite#142-v2");
  assert.equal(taskBranch("wedding-invite#142@v12"), "kiln/wedding-invite#142-v12");
  assert.throws(() => taskBranch("wedding-invite#142@v0"), PrError);
});

test("a branch outside kiln/ or with path tricks is refused before any request", async () => {
  for (const bad of ["main", "kiln/", "kiln/../x", "kiln/a b", "kiln/a?x=1", "kiln/a&b", "kiln/x.lock", "kiln/x.", "kiln//x", "kiln/.x", "refs/heads/kiln/x", "kiln/x\n"]) {
    assert.throws(() => assertTaskBranch(bad), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT", bad);
    const fake = new FakeGithub();
    await assert.rejects(async () => ensureDraftPr({ ...input(fake), branch: bad }), PrError);
    assert.deepEqual(fake.log, []);
  }
});
