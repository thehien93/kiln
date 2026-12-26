import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { manualClock } from "../scheduler/testkit.ts";
import { verifiedPatchId } from "../reconciler/patch-ids.ts";
import { HEAD_ADOPTED_EVENT } from "../state/index.ts";
import { Store } from "../store/index.ts";
import { DIFF_ACCEPTED_EVENT, DIFF_CHECKED_EVENT, diffClearance, diffFactsOf, factsDigest } from "./diff-facts.ts";
import type { DiffFactsPayload } from "./diff-facts.ts";
import { VERIFIED_EVENT, lastFailedVerify, lastGraded, verifiedBySha } from "./facts.ts";

// Spec 4.2 line 320: after a person's head every earlier verdict, verify result and diff check is void, whatever reads it. One test per reader, each with the
// same events written before and after the adoption: a reader that does not cut at the adoption sees the old ones and fails here.
const dir = mkdtempSync(join(tmpdir(), "kiln-inforce-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const T = "site#1";
const BASE = "b".repeat(40);
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
let n = 0;
const store = (): Store => { const s = Store.open(join(dir, `db-${n++}.sqlite`), { clock: manualClock().now }); s.createTask({ id: T, project: "site", maxRuns: 10 }); return s; };
const verified = (s: Store, sha: string, passed: boolean): void => void s.appendEvent({ taskId: T, type: VERIFIED_EVENT, payload: { sha, passed, stage: "verify", reason: "x", result: passed ? { passed: true, tiers: [] } : { passed: false, tiers: [] }, grading: { base: BASE, failed: null } } });
const adopt = (s: Store, sha: string): void => void s.appendEvent({ taskId: T, type: HEAD_ADOPTED_EVENT, payload: { sha } });
const facts = (sha: string): DiffFactsPayload => ({ sha, base: BASE, origin: BASE, facts: [{ kind: "ts_ignore", path: "x.ts", line: 1, text: "// @ts-ignore" }], total: 1, truncated: false });

test("verifiedBySha for a gate: the verdict of before the adoption is gone; for checkpoint progress ('any') it stays", () => {
  const s = store();
  verified(s, OLD, true);
  adopt(s, NEW);
  verified(s, NEW, true);
  assert.deepEqual([...verifiedBySha(s, T, BASE).keys()], [NEW]);
  assert.deepEqual([...verifiedBySha(s, T, "any").keys()].sort(), [OLD, NEW].sort());
  s.close();
});

test("lastFailedVerify: a failed verify of before the adoption is not shown to the next run", () => {
  const s = store();
  verified(s, OLD, false);
  assert.notEqual(lastFailedVerify(s, T), null, "before the adoption it counts");
  adopt(s, NEW);
  assert.equal(lastFailedVerify(s, T), null);
  s.close();
});

test("lastGraded: the newest graded verdict is one after the adoption, or none", () => {
  const s = store();
  verified(s, OLD, true);
  adopt(s, NEW);
  assert.equal(lastGraded(s, T, BASE), undefined);
  verified(s, NEW, false);
  assert.equal(lastGraded(s, T, BASE)?.sha, NEW);
  s.close();
});

test("diffFactsOf and diffClearance: a diff check and an accepting evaluation of before the adoption do not count, even for the same head", () => {
  const s = store();
  const p = facts(OLD);
  s.appendEvent({ taskId: T, type: DIFF_CHECKED_EVENT, payload: p });
  s.appendEvent({ taskId: T, type: DIFF_ACCEPTED_EVENT, payload: { headSha: OLD, base: BASE, digest: factsDigest(p) } });
  assert.equal(diffClearance(s, T, BASE, OLD).ok, true, "before the adoption it counts");
  adopt(s, OLD);
  assert.equal(diffFactsOf(s, T, BASE, OLD), undefined, "the check is void");
  s.appendEvent({ taskId: T, type: DIFF_CHECKED_EVENT, payload: p });
  const again = diffClearance(s, T, BASE, OLD);
  assert.equal(again.ok, false, "the new check found facts, and the old acceptance does not name them any more");
  s.close();
});

test("verifiedPatchId: the patch-id of an accept before the adoption is not the one the PR is compared with", () => {
  const s = store();
  s.appendEvent({ taskId: T, type: "eval.verdict", payload: { decision: "accept", patchId: "c".repeat(40) } });
  const task = s.getTask(T)!;
  assert.equal(verifiedPatchId(s, task), "c".repeat(40));
  adopt(s, NEW);
  assert.equal(verifiedPatchId(s, task), undefined);
  s.close();
});
