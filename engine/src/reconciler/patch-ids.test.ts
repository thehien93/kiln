import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitError, patchId } from "../git/index.ts";
import { gitPatchIds, verifiedPatchId } from "./patch-ids.ts";
import { Repo } from "./ports-testkit.ts";
import { ENGINE, PROJECT, rig, sha } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const BRANCH = "kiln/proj-1";
const REF = `refs/heads/${BRANCH}`;

/** A repo with a base commit, the head the evaluator accepted (on a side branch) and a task that waits for its PR to be merged. */
async function world(over: { fetch?: () => Promise<void>; maxDiffBytes?: number; timeoutMs?: number; verdict?: "right" | "none" | "other" } = {}) {
  const repo = await new Repo().init();
  const base = await repo.commit("base", { "a.txt": "one\n" });
  const head = await repo.commit("feature", { "a.txt": "one\ntwo\n" }, { parent: base, branch: "feature" });
  const verified = (await patchId(repo.dir, base, head))!;
  const r = rig();
  r.deps.patchIds = gitPatchIds({ store: r.store, gitDir: repo.dir, ...over });
  r.task("proj#1", "AWAIT_HUMAN", { claimed: true, pr: 101 });
  r.store.beginPush(PROJECT, REF, sha(2));
  r.store.promotePush(PROJECT, REF);
  if (over.verdict !== "none") r.store.appendEvent({ taskId: "proj#1", type: "eval.verdict", payload: { decision: "accept", headSha: head, findings: 0, patchId: over.verdict === "other" ? sha(5) : verified } });
  const merge = async (mergeSha: string): Promise<{ payload: Record<string, unknown>; r: Rig }> => {
    r.github.addPr({ headRef: BRANCH, state: "closed", mergedAt: "2026-12-01T00:00:00Z", mergeSha, mergedBy: ENGINE, headSha: sha(2) });
    await reconcileTick(r.deps);
    return { payload: r.store.listEvents("proj#1").find((e) => e.type === "task.merged")?.payload as Record<string, unknown>, r };
  };
  return { repo, r, base, head, verified, merge, done: async () => { r.cleanup(); await repo.done(); } };
}

test("an engine merge whose commit carries the verified change is recorded with acVerifiedPatchId, from real git", async () => {
  const w = await world();
  const m = await w.repo.commit("squash", { "a.txt": "one\ntwo\n" }, { parent: w.base });
  const { payload } = await w.merge(m);
  assert.equal(payload["acVerifiedPatchId"], w.verified);
  assert.equal(payload["acMismatch"], undefined);
  await w.done();
});

test("a merge commit with other content is a mismatch, and so is one when nothing verified was recorded", async () => {
  for (const verdict of ["right", "none", "other"] as const) {
    const w = await world({ verdict });
    const content = verdict === "right" ? "one\nthree\n" : "one\ntwo\n";
    const m = await w.repo.commit("squash", { "a.txt": content }, { parent: w.base });
    const { payload } = await w.merge(m);
    assert.equal(payload["acVerifiedPatchId"], undefined, verdict);
    assert.equal(payload["acMismatch"], true, verdict);
    await w.done();
  }
});

test("a merge that landed after the tick's fetch: fetched once, then answered; still missing after the fetch is unknown, never an id", async () => {
  let w = await world();
  const late = await w.repo.commit("squash", { "a.txt": "one\ntwo\n" }, { parent: w.base });
  let fetched = 0;
  // The repo has the commit already, so the fetch hook cannot be observed here: hide it behind a second repo for the ofMerge call itself.
  const other = await new Repo().init();
  const ob = await other.commit("base", { "a.txt": "one\n" });
  const ids = gitPatchIds({ store: w.r.store, gitDir: other.dir, fetch: async () => { fetched++; await other.commit("squash", { "a.txt": "one\ntwo\n" }, { parent: ob }); } });
  const task = w.r.store.getTask("proj#1")!;
  assert.equal(verifiedPatchId(w.r.store, task), w.verified);
  await assert.rejects(ids.ofMerge(late), (e: unknown) => e instanceof GitError && e.code === "SHA_MISSING", "the fetch did not bring this sha");
  assert.equal(fetched, 1, "exactly one fetch");
  const got = await ids.ofMerge(other.tip);
  assert.equal(got, w.verified);
  assert.equal(fetched, 1, "a commit that is there is not fetched for");
  await other.done();
  await w.done();
  w = await world();
  const rep = await (async () => { w.r.github.addPr({ headRef: BRANCH, state: "closed", mergedAt: "2026-12-01T00:00:00Z", mergeSha: "d".repeat(40), mergedBy: ENGINE, headSha: sha(2) }); return reconcileTick(w.r.deps); })();
  assert.ok(rep.findings.some((f) => f.code === "unknown-evidence" && f.detail.includes("patch-id")));
  assert.equal((w.r.store.listEvents("proj#1").find((e) => e.type === "task.merged")?.payload as { acMismatch?: boolean }).acMismatch, true);
  await w.done();
});

test("a diff over the size limit is an answer of 'unknown' (a throw), and a root commit gives null", async () => {
  const w = await world({ maxDiffBytes: 10 });
  const m = await w.repo.commit("squash", { "a.txt": "one\ntwo\n" }, { parent: w.base });
  await assert.rejects(gitPatchIds({ store: w.r.store, gitDir: w.repo.dir, maxDiffBytes: 10 }).ofMerge(m), (e: unknown) => e instanceof GitError && e.code === "OUTPUT_LIMIT");
  assert.equal(await gitPatchIds({ store: w.r.store, gitDir: w.repo.dir }).ofMerge(w.base), null, "a root commit has no parent");
  const same = await w.repo.commit("empty", { "a.txt": "one\ntwo\n" }, { parent: m });
  assert.equal(await gitPatchIds({ store: w.r.store, gitDir: w.repo.dir }).ofMerge(same), null, "an empty diff has no id");
  await w.done();
});

test("the verified id is the newest accept verdict's own field; a malformed one, a reject and no verdict give undefined", async () => {
  const r = rig();
  const t = r.task("proj#1", "PR_OPEN", { claimed: true });
  const ev = (payload: object) => r.store.appendEvent({ taskId: t.id, type: "eval.verdict", payload });
  assert.equal(verifiedPatchId(r.store, t), undefined);
  ev({ decision: "accept", headSha: sha(1), findings: 0, patchId: sha(3) });
  ev({ decision: "reject", headSha: sha(2), findings: 1, patchId: sha(4) });
  assert.equal(verifiedPatchId(r.store, t), sha(3), "a reject does not replace an accept");
  ev({ decision: "accept", headSha: sha(2), findings: 0, patchId: sha(6) });
  assert.equal(verifiedPatchId(r.store, t), sha(6), "the newest accept");
  ev({ decision: "accept", headSha: sha(2), findings: 0, patchId: "not-a-sha" });
  assert.equal(verifiedPatchId(r.store, t), undefined, "the newest accept is malformed: nothing, not an older id");
  r.cleanup();
});

/**
 * A `git` first on PATH that never ends when it is asked for a diff and is the real git for everything else. The read over the
 * time limit is then certain (a limit of 1 ms hoped that git is slower than that, and was red twice in CI: issue #98).
 */
function withGitThatHangsOnDiff<T>(body: () => Promise<T>): Promise<T> {
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "kiln-hang-git-"));
  writeFileSync(join(dir, "git"), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = diff ]; then exec sleep 60; fi; done\nexec '${real}' "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  const saved = process.env["PATH"];
  process.env["PATH"] = `${dir}:${saved ?? ""}`;
  return body().finally(() => { process.env["PATH"] = saved; });
}

test("a read over the time limit is a TIMEOUT throw: the merge is 'not known' (unknown-evidence, mismatch, no id), never 'no patch id'", async () => {
  const w = await world({ timeoutMs: 300 });
  const m = await w.repo.commit("squash", { "a.txt": "one\ntwo\n" }, { parent: w.base });
  await withGitThatHangsOnDiff(async () => {
    const t0 = Date.now();
    await assert.rejects(gitPatchIds({ store: w.r.store, gitDir: w.repo.dir, timeoutMs: 300 }).ofMerge(m), (e: unknown) => e instanceof GitError && e.code === "TIMEOUT");
    assert.ok(Date.now() - t0 < 20_000, "the hanging git was killed at the limit, not waited for");
    w.r.github.addPr({ headRef: BRANCH, state: "closed", mergedAt: "2026-12-01T00:00:00Z", mergeSha: m, mergedBy: ENGINE, headSha: sha(2) });
    const rep = await reconcileTick(w.r.deps);
    assert.ok(rep.findings.some((f) => f.code === "unknown-evidence" && f.detail.includes("patch-id") && f.detail.includes("GitError")), "reported as unreadable");
    const payload = w.r.store.listEvents("proj#1").find((e) => e.type === "task.merged")?.payload as Record<string, unknown>;
    assert.equal(payload["acMismatch"], true);
    assert.equal(payload["acVerifiedPatchId"], undefined, "an unknown read never records an id");
  });
  await w.done();
});
