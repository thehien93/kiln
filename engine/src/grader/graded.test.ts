import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createProjectRepos, publish, runGit, withLock } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { cleanup, commitFiles, tmp } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import type { Slot } from "../workspace/index.ts";
import type { VerifyOptions, VerifyReport } from "../verify/index.ts";
import { GraderError, MIN_RUN_MS, assertGraded, graderSlug, stepLimits, sweepGraderRefs } from "./index.ts";
import { verifyGradedWith } from "./verify.ts";
import type { SingleRun } from "./index.ts";

let dir: string;
let project: ProjectGit;
let n = 0;
before(async () => { dir = await tmp(); project = await createProjectRepos(dir); });
after(async () => { await cleanup(dir); });

/** Commits and keeps `main` at the newest one: the publish refspec of the mirror needs the base branch to exist. */
async function commit(files: Files): Promise<string> {
  const sha = await commitFiles(project.engineGit, files, { date: `2026-02-01T00:00:${String(n++ % 60).padStart(2, "0")}Z` });
  await runGit(["update-ref", "refs/heads/main", sha], { gitDir: project.engineGit });
  return sha;
}
const slot = { projectId: "p", slotId: "s", runner: { name: "r" } } as unknown as Slot;

const report = (o: VerifyOptions, passed: boolean, over: Partial<VerifyReport> = {}): VerifyReport => ({
  outcome: passed ? "passed" : "failed", passed, sha: o.sha, verifyId: o.verifyId ?? "x", stage: "verify", exitCode: passed ? 0 : 1, oomKilled: false, reason: passed ? "verify exited 0" : "verify exited 1",
  evidence: passed ? { state: "valid", result: { passed: true, tiers: [{ tier: "V1", status: "pass" }] } } as VerifyReport["evidence"] : { state: "not_collected" }, vetoed: false,
  briefResult: passed ? null : { passed: false, tiers: [{ tier: "V1", status: "fail", summary: "x" }] }, logTail: "", durationMs: 1, cleanupFailed: false, ...over,
});

/** A fake single run: `says(o)` decides by the commit it is given. Every call is logged. */
function fake(says: (o: VerifyOptions, i: number) => VerifyReport | Promise<VerifyReport>): { run: SingleRun; calls: VerifyOptions[] } {
  const calls: VerifyOptions[] = [];
  return { calls, run: async (o) => { calls.push(o); return await says(o, calls.length); } };
}

const refsOf = async (gitDir: string): Promise<string> => (await runGit(["for-each-ref", "--format=%(refname)", "refs/heads/kiln-grade/"], { gitDir })).stdout.toString();
let t = 0;
const grade = async (base: string, head: string, run: SingleRun, over: { budgetMs?: number; now?: () => number } = {}) => await verifyGradedWith({
  slot, project, base, head, task: `gt#${t++}`, baseBranch: "main", verifyId: `vtest-${t}`, budgetMs: 60 * 60_000, now: () => 0, commands: { setupInstall: "i", verify: "v" }, writablePaths: [], ...over,
}, run);

describe("both versions count (spec 2, P10)", () => {
  test("a head that does not touch the grader is graded once, on the grader tree", async () => {
    const b2 = await commit({ scripts: { verify: "real\n" }, "src.txt": "1" });
    const h2 = await commit({ scripts: { verify: "real\n" }, "src.txt": "2" });
    const f = fake((o) => report(o, true));
    const r = await grade(b2, h2, f.run);
    assert.equal(f.calls.length, 1);
    assert.equal(r.grading.touched, false);
    assert.equal(r.passed, true);
    assert.equal(r.grading.failed, "none");
    assert.equal(r.sha, h2, "the result is about the head, not the grader commit");
    assert.equal(assertGraded(r), r);
  });

  test("a head that touches the grader is graded on the grader tree AND on itself, each with its own id, and both must pass", async () => {
    const base = await commit({ scripts: { verify: "real\n" }, "a.txt": "1" });
    const head = await commit({ scripts: { verify: "exit 0\n" }, "a.txt": "2" });
    const f = fake((o) => report(o, true));
    const r = await grade(base, head, f.run);
    assert.equal(f.calls.length, 2);
    assert.notEqual(f.calls[0]!.sha, head, "the first run grades the grader tree, never the head");
    assert.equal(f.calls[1]!.sha, head, "the second run grades the head itself");
    assert.match(f.calls[0]!.verifyId!, /-b$/);
    assert.match(f.calls[1]!.verifyId!, /-h$/);
    assert.deepEqual([r.grading.baseRun.verifyId, r.grading.branchRun?.verifyId], [f.calls[0]!.verifyId, f.calls[1]!.verifyId]);
    assert.equal(r.passed, true);
    assert.deepEqual(r.grading.changed, ["scripts/verify"]);
    assert.equal(r.grading.touched, true);
    assert.equal(r.grading.base, base, "the base of the task is the base the grader came from");
  });

  test("the base version fails, the branch version passes (the cheating head): a fail that names the base version first", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "exit 0\n" } });
    const f = fake((o, i) => report(o, i === 2));
    const r = await grade(base, head, f.run);
    assert.equal(r.passed, false);
    assert.equal(r.grading.failed, "base");
    assert.match(r.reason, /^base version/);
    assert.equal(r.grading.baseRun.passed, false);
    assert.equal(r.grading.branchRun?.passed, true);
    assert.notEqual(r.briefResult, null, "the next run gets the findings of the version that failed");
  });

  test("the base version passes, the branch version fails (a stricter grader that the code breaks): a fail that names the branch version", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "stricter\n" } });
    const f = fake((o, i) => report(o, i === 1, i === 2 ? { briefResult: { passed: false, tiers: [{ tier: "V1", status: "fail", summary: "branch rule" }] } } : {}));
    const r = await grade(base, head, f.run);
    assert.equal(r.passed, false);
    assert.equal(r.grading.failed, "branch");
    assert.match(r.reason, /^branch version/);
    assert.equal(r.briefResult?.tiers[0]?.summary, "branch rule", "the findings are the branch run's own");
  });

  test("both fail: the base version's findings stand and the reason names both", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    const r = await grade(base, head, fake((o) => report(o, false)).run);
    assert.equal(r.grading.failed, "both");
    assert.match(r.reason, /base version.*branch version/);
  });

  test("a pass records the base run's report: the head's own evidence never stands for the pass", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    const mark = (s: string) => ({ state: "valid", result: { passed: true, tiers: [{ tier: "V1", status: "pass", summary: s }] } }) as VerifyReport["evidence"];
    const r = await grade(base, head, fake((o, i) => report(o, true, { evidence: mark(i === 1 ? "base" : "branch") })).run);
    assert.equal(r.evidence.state === "valid" && r.evidence.result.tiers[0]?.summary, "base");
    assert.equal(r.parts.branch?.evidence.state === "valid" && r.parts.branch.evidence.result.tiers[0]?.summary, "branch");
  });
});

describe("what is not a verdict", () => {
  test("an infrastructure error from the branch run rejects: nothing is returned, and the grader ref is gone from engine.git and the mirror", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    const f = fake((o, i) => { if (i === 2) throw new Error("docker went away"); return report(o, true); });
    await assert.rejects(grade(base, head, f.run), /docker went away/);
    assert.equal(f.calls.length, 2);
    assert.equal(await refsOf(project.engineGit), "");
    assert.equal(await refsOf(project.mirrorGit), "");
  });

  test("a task id that cannot be a ref name is a GraderError of class config before any run", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const f = fake((o) => report(o, true));
    await assert.rejects(verifyGradedWith({ slot, project, base, head: base, task: "no spaces here", baseBranch: "main", verifyId: "vtest-9999", budgetMs: 1e6, now: () => 0, commands: { setupInstall: "i", verify: "v" }, writablePaths: [] }, f.run), (e: unknown) => e instanceof GraderError && e.code === "invalid_task");
    assert.equal(f.calls.length, 0);
  });

  test("the grader ref is published while the runs go and removed after them", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    const seen: string[] = [];
    const f = fake(async (o) => { seen.push(await refsOf(project.mirrorGit)); return report(o, true); });
    await grade(base, head, f.run);
    assert.ok(seen.every((s) => s.includes("kiln-grade/gt-")), "the mirror holds the grader commit during the runs");
    assert.equal(await refsOf(project.mirrorGit), "");
  });

  test("refs of this task that a crash left are removed too, and those of another task stay", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    const task = `lt#${t}`;
    await runGit(["update-ref", `refs/heads/kiln-grade/${graderSlug(task)}/${"1".repeat(40)}`, base], { gitDir: project.engineGit });
    await runGit(["update-ref", `refs/heads/kiln-grade/other-1/${"2".repeat(40)}`, base], { gitDir: project.engineGit });
    await verifyGradedWith({ slot, project, base, head, task, baseBranch: "main", verifyId: "vtest-8888", budgetMs: 1e6, now: () => 0, commands: { setupInstall: "i", verify: "v" }, writablePaths: [] }, fake((o) => report(o, true)).run);
    assert.equal((await refsOf(project.engineGit)).trim(), `refs/heads/kiln-grade/other-1/${"2".repeat(40)}`);
    await runGit(["update-ref", "-d", `refs/heads/kiln-grade/other-1/${"2".repeat(40)}`], { gitDir: project.engineGit });
  });

  test("a ref that a killed engine left is removed when the task is graded again, even if the grading fails at the start", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    const task = `st#${t}`;
    const stale = `refs/heads/kiln-grade/${graderSlug(task)}/${"3".repeat(40)}`;
    await runGit(["update-ref", stale, base], { gitDir: project.engineGit });
    await publish(project, { base: "main" });
    assert.match(await refsOf(project.mirrorGit), /st-/, "control: the mirror holds it");
    await verifyGradedWith({ slot, project, base, head, task, baseBranch: "main", verifyId: "vtest-6666", budgetMs: 1e6, now: () => 0, commands: { setupInstall: "i", verify: "v" }, writablePaths: [] }, fake((o) => report(o, true)).run);
    assert.equal(await refsOf(project.engineGit), "");
    assert.equal(await refsOf(project.mirrorGit), "", "and from the mirror");
  });

  test("a sweep removes the refs of every task that is not running, from engine.git and the mirror, and never one that is", async () => {
    const base = await commit({ a: "1" });
    for (const slug of ["gone-1", "busy-1"]) await runGit(["update-ref", `refs/heads/kiln-grade/${slug}/${"4".repeat(40)}`, base], { gitDir: project.engineGit });
    await publish(project, { base: "main" });
    const r = await sweepGraderRefs(project, "main", () => new Set(["busy-1"]));
    assert.equal(r.ok, true);
    assert.deepEqual(r.removed, [`refs/heads/kiln-grade/gone-1/${"4".repeat(40)}`]);
    assert.match(await refsOf(project.engineGit), /busy-1/);
    assert.ok(!(await refsOf(project.mirrorGit)).includes("gone-1"));
    await sweepGraderRefs(project, "main", () => new Set());
    assert.equal(await refsOf(project.engineGit), "");
  });

  test("the sweep asks which tasks are running only once it holds the project lock, so a task claimed while it waited keeps its ref", async () => {
    const base = await commit({ a: "1" });
    await runGit(["update-ref", `refs/heads/kiln-grade/late-1/${"6".repeat(40)}`, base], { gitDir: project.engineGit });
    await publish(project, { base: "main" });
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const holder = withLock(project.lockPath, async () => { await gate; });
    let busy = false; // late-1 becomes busy while the sweep waits for the lock
    let asked = 0;
    const sweep = sweepGraderRefs(project, "main", () => { asked += 1; return new Set(busy ? ["late-1"] : []); });
    await new Promise((r) => setTimeout(r, 50));
    const askedWhileHeld = asked;
    busy = true;
    open();
    await holder;
    assert.equal(askedWhileHeld, 0, "not asked while another holder has the lock");
    const r = await sweep;
    assert.equal(r.ok, true);
    assert.equal(asked, 1);
    assert.match(await refsOf(project.engineGit), /late-1/);
  });

  test("task ids with # and @ get a ref slug from the task branch", () => {
    assert.equal(graderSlug("app#142"), "app-142");
    assert.equal(graderSlug("app#142@v2"), "app-142-v2");
  });
});

describe("one time limit for both runs", () => {
  test("step limits add up to the time left, and are the old 15, 15, 30 minutes at the default 60", () => {
    assert.deepEqual(stepLimits(60 * 60_000), { installTimeoutMs: 15 * 60_000, rebuildTimeoutMs: 15 * 60_000, verifyTimeoutMs: 30 * 60_000 });
    const s = stepLimits(20_000);
    assert.equal(s.installTimeoutMs + s.rebuildTimeoutMs + s.verifyTimeoutMs, 20_000);
    assert.deepEqual(stepLimits(1), { installTimeoutMs: 1000, rebuildTimeoutMs: 1000, verifyTimeoutMs: 1000 });
  });

  test("the branch run only gets what the base run left", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    let clock = 0;
    const f = fake((o) => { clock += 600_000; return report(o, true); });
    await grade(base, head, f.run, { budgetMs: 1_000_000, now: () => clock });
    assert.equal(f.calls[0]!.verifyTimeoutMs, 500_000);
    assert.equal(f.calls[1]!.verifyTimeoutMs, 200_000, "(1000000 - 600000) / 2");
  });

  test("no time left for the branch run is a timed out FAIL that names the branch version, never a thrown config error, and the run is not started", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    let clock = 0;
    const f = fake((o) => { clock += 1_000_000; return report(o, true); });
    const r = await grade(base, head, f.run, { budgetMs: 1_000_000 + MIN_RUN_MS - 1, now: () => clock });
    assert.equal(f.calls.length, 1);
    assert.equal(r.passed, false);
    assert.equal(r.outcome, "timed_out");
    assert.equal(r.grading.failed, "branch");
  });
});

describe("what the runs are given", () => {
  test("the kit directory and the caller's guardrail globs reach both runs", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "other\n" } });
    const f = fake((o) => report(o, true));
    await verifyGradedWith({ slot, project, base, head, task: "kt#77", baseBranch: "main", verifyId: "vtest-7777", budgetMs: 1e6, now: () => 0, commands: { setupInstall: "i", verify: "v" }, writablePaths: [], projectGuardrails: ["extra/**"], kitDir: new URL("../../../kit", import.meta.url).pathname }, f.run);
    assert.equal(f.calls.length, 2);
    for (const c of f.calls) assert.deepEqual(c.projectGuardrails, ["extra/**"]);
    for (const c of f.calls) assert.ok(c.kitDir?.endsWith("/kit"));
  });

  test("a report that verifyGraded did not make is refused by the loop's check", () => {
    assert.throws(() => assertGraded({ passed: true }), /did not come from verifyGraded/);
  });
});
