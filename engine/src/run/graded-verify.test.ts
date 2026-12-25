import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GraderError } from "../grader/index.ts";
import { verifyGradedWith } from "../grader/verify.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { runGit } from "../git/index.ts";
import { VerifyInfraError, VerifyInputError } from "../verify/index.ts";
import type { VerifyOptions, VerifyReport } from "../verify/index.ts";
import type { Slot } from "../workspace/index.ts";
import { dockerWorkspace } from "./docker-workspace.ts";
import { VERIFIED_EVENT, lastFailedVerify, verifiedBySha } from "./facts.ts";
import { gradingSection } from "./grading-brief.ts";
import type { VerifiedPayload } from "./facts.ts";
import { classifyFor } from "./state.ts";
import { verifyCommit } from "./steps.ts";
import { FAIL, PASS, makeEnv } from "./test-kit.ts";
import type { Env } from "./test-kit.ts";

// The loop's verify through the production workspace (`dockerWorkspace().verify` -> `verifyGraded`) and the production `verifyCommit`, with
// real git and a fake single run, so each rule runs in milliseconds. The same rules run on real containers in graded-verify.docker.test.ts.
const slot = { projectId: "proj", slotId: "s1", runner: { name: "r" }, key: "proj.s1" } as unknown as Slot;

async function setup(says: (o: VerifyOptions, i: number) => VerifyReport | Promise<VerifyReport>) {
  const e = await makeEnv({ steps: 1 });
  const { deps } = e;
  e.store.createTask({ id: deps.cfg.task.task_id, project: "proj", maxRuns: 20 });
  const calls: VerifyOptions[] = [];
  const ws = dockerWorkspace({
    cfg: deps.cfg, git: e.git, store: deps.store, tmpDir: deps.tmpDir, clock: deps.clock, baseReader: deps.baseReader, slotId: "s1", slotEnv: {}, ports: {}, allowlist: [],
    api: { destroySlot: async () => undefined, createSlot: async () => slot, grade: async (g) => await verifyGradedWith(g, async (o) => { calls.push(o); return { ...(await says(o, calls.length)), sha: o.sha, verifyId: o.verifyId ?? "x" }; }) },
  });
  // The head adds `scripts/verify` that base does not have: the grader tree deletes it, so the head touches the grader.
  const touching = await commitFiles(e.git.engineGit, { "a.txt": "one\n", scripts: { verify: "exit 0\n" } }, { parent: e.base });
  const plain = await commitFiles(e.git.engineGit, { "a.txt": "two\n" }, { parent: e.base });
  const d = { ...deps, workspace: { ...deps.workspace, verify: ws.verify } };
  return { e, d, calls, touching, plain };
}
const events = (e: Env): VerifiedPayload[] => e.store.listEvents(e.deps.cfg.task.task_id).filter((x) => x.type === VERIFIED_EVENT).map((x) => x.payload as VerifiedPayload);

test("the loop's verify grades the grader tree, then the head: the cheating head fails and the event says the base version failed", async () => {
  const { e, d, calls, touching } = await setup((o, i) => (i === 1 ? FAIL : PASS));
  try {
    const end = await verifyCommit(d, touching, "r-0001");
    assert.equal(end, undefined);
    assert.equal(calls.length, 2, "both versions were graded");
    assert.notEqual(calls[0]!.sha, touching);
    assert.equal(calls[1]!.sha, touching);
    const [p] = events(e);
    assert.equal(p!.passed, false);
    assert.equal(p!.sha, touching, "the verdict is about the head, never the grader commit");
    assert.equal(p!.grading.failed, "base");
    assert.equal(p!.grading.touched, true);
    assert.deepEqual(p!.grading.changed, ["scripts/verify"]);
    assert.equal(p!.grading.base, e.base, "graded against the base of the task");
    assert.match(p!.reason, /^base version/);
    assert.match(p!.grading.baseRun.verifyId, /-b$/);
    assert.match(p!.grading.branchRun!.verifyId, /-h$/);
    assert.notEqual(p!.result, null, "the next run gets findings");
    assert.equal(p!.result!.passed, false);
  } finally { e.close(); }
});

test("a stricter grader of the branch that the code breaks fails with the branch version named", async () => {
  const { e, d, touching } = await setup((o, i) => (i === 1 ? PASS : FAIL));
  try {
    await verifyCommit(d, touching, "r-0002");
    const [p] = events(e);
    assert.equal(p!.passed, false);
    assert.equal(p!.grading.failed, "branch");
    assert.match(p!.reason, /^branch version/);
  } finally { e.close(); }
});

test("an honest head that touches nothing is graded once, passes, and stores its result", async () => {
  const { e, d, calls, plain } = await setup(() => PASS);
  try {
    assert.equal(await verifyCommit(d, plain, "r-0003"), undefined);
    assert.equal(calls.length, 1);
    const [p] = events(e);
    assert.equal(p!.passed, true);
    assert.equal(p!.grading.touched, false);
    assert.ok(existsSync(join(d.dossier.root, "evidence", "run-r-0003", "verify.json")));
    assert.equal(verifiedBySha(e.store, d.cfg.task.task_id, e.base).get(plain)?.passed, true);
  } finally { e.close(); }
});

test("a pass of a touching head stores both versions' results under their own labels", async () => {
  const { e, d, touching } = await setup(() => PASS);
  try {
    await verifyCommit(d, touching, "r-0004");
    for (const label of ["run-r-0004", "run-r-0004-branch"]) assert.ok(existsSync(join(d.dossier.root, "evidence", label, "verify.json")), label);
    assert.equal(JSON.parse(readFileSync(join(d.dossier.root, "evidence", "run-r-0004", "verify.json"), "utf8")).passed, true);
  } finally { e.close(); }
});

test("a failed install is setup_failed only when the BASE version failed it; a timeout is never setup_failed", async () => {
  const installFail = { ...FAIL, stage: "install" as const, reason: "install exited 1" };
  const a = await setup((o, i) => (i === 1 ? installFail : PASS));
  try {
    const end = await verifyCommit(a.d, a.touching, "r-0005");
    assert.equal(end?.status, "blocked");
    assert.equal(end?.status === "blocked" && end.reason, "setup_failed");
  } finally { a.e.close(); }
  const b = await setup((o, i) => (i === 1 ? PASS : installFail));
  try {
    assert.equal(await verifyCommit(b.d, b.touching, "r-0006"), undefined, "the head's own install failing after the base install passed is a verify fail");
    assert.equal(events(b.e)[0]!.grading.failed, "branch");
  } finally { b.e.close(); }
  const c = await setup(() => ({ ...installFail, outcome: "timed_out" as const, exitCode: null }));
  try {
    assert.equal(await verifyCommit(c.d, c.plain, "r-0007"), undefined);
    assert.equal(events(c.e)[0]!.timedOut, true);
  } finally { c.e.close(); }
});

test("a crash between the runs records nothing; the repeat grades again and records one verdict", async () => {
  let boom = true;
  const { e, d, calls, touching } = await setup((o, i) => {
    if (i === 2 && boom) { boom = false; throw new VerifyInfraError("verify", "x", new Error("docker died")); }
    return PASS;
  });
  try {
    await assert.rejects(verifyCommit(d, touching, "r-0008"), VerifyInfraError);
    assert.equal(events(e).length, 0, "no half verdict");
    assert.equal(await verifyCommit(d, touching, "r-0008"), undefined);
    assert.equal(calls.length, 4);
    assert.equal(events(e).length, 1);
    assert.equal(events(e)[0]!.passed, true);
  } finally { e.close(); }
});

test("a verdict that is not graded, or graded against another base, is not a verdict", async () => {
  const { e, d, plain } = await setup(() => PASS);
  try {
    const id = d.cfg.task.task_id;
    e.store.appendEvent({ taskId: id, type: VERIFIED_EVENT, payload: { sha: plain, passed: true, stage: "verify", reason: "x", result: null } });
    assert.equal(verifiedBySha(e.store, id, "any").size, 0, "an event without the grading record counts for nothing");
    await verifyCommit(d, plain, "r-0009");
    assert.equal(verifiedBySha(e.store, id, e.base).has(plain), true);
    assert.equal(verifiedBySha(e.store, id, "f".repeat(40)).has(plain), false, "graded against another base: not this task's verdict");
    assert.equal(verifiedBySha(e.store, id, "any").has(plain), true);
  } finally { e.close(); }
});

test("the loop refuses a verify result that verifyGraded did not make", async () => {
  const { e, d, plain } = await setup(() => PASS);
  try {
    const raw = { ...d, workspace: { ...d.workspace, verify: async () => PASS as never } };
    await assert.rejects(verifyCommit(raw, plain, "r-0010"), /did not come from verifyGraded/);
  } finally { e.close(); }
});

test("errors of the grading step have their class by code: GraderError and VerifyError are policy, config or infrastructure, never a pass", async () => {
  const { e, d } = await setup(() => PASS);
  try {
    const kind = (x: unknown): string => classifyFor(d, x).kind;
    assert.equal(kind(new GraderError("invalid_path", "x")), "policy");
    assert.equal(kind(new GraderError("path_conflict", "x")), "policy");
    assert.equal(kind(new GraderError("too_large", "x")), "policy");
    assert.equal(kind(new GraderError("invalid_task", "x")), "config");
    assert.equal(kind(new GraderError("kit_config", "x")), "config");
    assert.equal(kind(new GraderError("git_failed", "x")), "infra");
    assert.equal(kind(new VerifyInputError("x")), "config");
    assert.equal(kind(new VerifyInfraError("verify", "x", new Error("y"))), "infra");
  } finally { e.close(); }
});

test("the grader ref of the task is gone from engine.git and the mirror after the verify", async () => {
  const { e, d, touching } = await setup(() => PASS);
  try {
    await verifyCommit(d, touching, "r-0011");
    for (const gitDir of [e.git.engineGit, e.git.mirrorGit]) assert.equal((await runGit(["for-each-ref", "refs/heads/kiln-grade/"], { gitDir })).stdout.toString(), "");
  } finally { e.close(); }
});

test("the brief of the next run names the version that failed in the engine's own words, from graded events of this base only", async () => {
  const { e, d, touching } = await setup((o, i) => (i === 1 ? FAIL : PASS));
  try {
    assert.equal(gradingSection(d), undefined, "nothing failed yet");
    e.store.appendEvent({ taskId: d.cfg.task.task_id, type: VERIFIED_EVENT, payload: { sha: touching, passed: false, stage: "verify", reason: "x", result: FAIL.briefResult, grading: { base: "f".repeat(40), failed: "branch" } } });
    assert.equal(gradingSection(d), undefined, "another base is not this task's verdict");
    await verifyCommit(d, touching, "r-0020");
    const text = String(gradingSection(d));
    assert.match(text, /The base version failed/);
    assert.match(text, /Do not change it to get green/);
    assert.ok(!text.includes("YOUR branch"), "only the version that failed is named");
  } finally { e.close(); }
});

test("lastFailedVerify takes graded events only: a failed event without the grading record gives the next run no findings", async () => {
  const { e, d } = await setup(() => PASS);
  try {
    e.store.appendEvent({ taskId: d.cfg.task.task_id, type: VERIFIED_EVENT, payload: { sha: e.base, passed: false, stage: "verify", reason: "x", result: FAIL.briefResult } });
    assert.equal(lastFailedVerify(e.store, d.cfg.task.task_id), null);
  } finally { e.close(); }
});
