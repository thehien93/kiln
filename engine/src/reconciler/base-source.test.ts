import assert from "node:assert/strict";
import { test } from "node:test";
import { runCli } from "../cli/commands.ts";
import { GitError, runGit } from "../git/index.ts";
import { Store, listNotices, readBaseCursor, setBaseCursor } from "../store/index.ts";
import { gitRevertSource, MAX_MESSAGE_BYTES } from "./base-source.ts";
import { humanNotifier } from "./notify.ts";
import { Repo } from "./ports-testkit.ts";
import { PROJECT, merged, rig } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";
import type { RevertSource } from "./types.ts";

async function env(over: { maxCommits?: number; maxReadBytes?: number } = {}) {
  const repo = await new Repo().init();
  const r = rig();
  const n = humanNotifier({ store: r.store, project: PROJECT, redact: (t) => t });
  const source = (store: Store = r.store) => gitRevertSource({ store, project: PROJECT, gitDir: repo.dir, baseBranch: "main", notify: n.notice, ...over });
  r.deps.base = source();
  r.deps.signal = n.signal;
  return { repo, r, n, source, done: async () => { r.cleanup(); await repo.done(); } };
}
const kinds = (r: Rig): string[] => listNotices(r.store, PROJECT, 50).notices.map((x) => x.kind);
const revertOf = (sha: string): string => `Revert "x"\n\nThis reverts commit ${sha}.\n`;
const cursor = (r: Rig): string | undefined => readBaseCursor(r.store, PROJECT);

test("the first read has no position: it reads nothing and moves the cursor to the tip only through advance; the next tick reads the revert in order", async () => {
  const e = await env();
  const a = await e.repo.commit("a", { f: "1" });
  const b = await e.repo.commit("b", { f: "2" });
  merged(e.r, "proj#1", "MERGED", a);
  const first = await e.r.deps.base.read();
  assert.deepEqual(first.commits, []);
  assert.equal(cursor(e.r), undefined, "reading alone moves nothing");
  await first.advance();
  assert.equal(cursor(e.r), b);
  const rv = await e.repo.commit("revert", { f: "3" });
  const msg = await e.repo.commit(revertOf(a), { f: "4" });
  const second = await e.r.deps.base.read();
  assert.deepEqual(second.commits.map((c) => c.sha), [rv, msg], "oldest first, only what the cursor does not reach");
  assert.equal(cursor(e.r), b, "still not moved");
  await reconcileTick(e.r.deps);
  assert.equal(e.r.store.getTask("proj#1")?.status, "REVERTED");
  assert.equal(cursor(e.r), msg);
  await e.done();
});

test("a read that was cut says complete: false, the tick leaves the cursor, and advance goes to the last commit it returned, in order", async () => {
  const e = await env({ maxCommits: 2 });
  await e.repo.commit("a", { f: "0" });
  await (await e.r.deps.base.read()).advance();
  const base = cursor(e.r);
  const c = [await e.repo.commit("c1", { f: "1" }), await e.repo.commit("c2", { f: "2" }), await e.repo.commit("c3", { f: "3" }), await e.repo.commit("c4", { f: "4" }), await e.repo.commit("c5", { f: "5" })];
  const rep = await reconcileTick(e.r.deps);
  assert.ok(rep.findings.some((f) => f.code === "truncated"));
  assert.equal(cursor(e.r), base, "the tick does not move the cursor after a cut read");
  assert.ok(kinds(e.r).includes("base-read-cut"));
  const seen: string[][] = [];
  for (let i = 0; i < 4; i++) {
    const rd = await e.r.deps.base.read();
    seen.push(rd.commits.map((x) => x.sha));
    await rd.advance();
    if (rd.complete) break;
  }
  assert.deepEqual(seen, [[c[0], c[1]], [c[2], c[3]], [c[4]]]);
  assert.equal(cursor(e.r), c[4]);
  await e.done();
});

test("a read cut by bytes is incomplete, whatever the number of commits", async () => {
  const e = await env({ maxReadBytes: 600 });
  await e.repo.commit("a", { f: "0" });
  await (await e.r.deps.base.read()).advance();
  await e.repo.commit("m1 " + "x".repeat(400), { f: "1" });
  await e.repo.commit("m2 " + "y".repeat(400), { f: "2" });
  const rd = await e.r.deps.base.read();
  assert.equal(rd.commits.length, 1);
  assert.equal(rd.complete, false);
  await e.done();
});

test("a base branch that was force-pushed: a person is told, every commit the cursor does not reach is read, and the revert on the new history is found", async () => {
  const e = await env();
  const a = await e.repo.commit("a", { f: "1" });
  const old = await e.repo.commit("old", { f: "2" });
  merged(e.r, "proj#1", "MERGED", a);
  await (await e.r.deps.base.read()).advance();
  assert.equal(cursor(e.r), old);
  const rewritten = await e.repo.commit(revertOf(a), { f: "9" }, { parent: a });
  await e.repo.forcePoint("main", rewritten);
  const rd = await e.r.deps.base.read();
  assert.deepEqual(rd.commits.map((c) => c.sha), [rewritten]);
  assert.deepEqual(kinds(e.r), ["base-rewritten", "base-baseline"], "the baseline notice of the first read, then the rewrite");
  await reconcileTick(e.r.deps);
  assert.equal(e.r.store.getTask("proj#1")?.status, "REVERTED");
  assert.equal(cursor(e.r), rewritten);
  await e.done();
});

test("a base branch that went back to a commit the cursor already passed: nothing to read, and the cursor still lands on the tip", async () => {
  const e = await env();
  const a = await e.repo.commit("a", { f: "1" });
  await e.repo.commit("b", { f: "2" });
  await (await e.r.deps.base.read()).advance();
  await e.repo.forcePoint("main", a);
  const rd = await e.r.deps.base.read();
  assert.deepEqual(rd.commits, []);
  assert.equal(rd.complete, true);
  await rd.advance();
  assert.equal(cursor(e.r), a);
  await e.done();
});

test("a cursor that is not in the repository: the whole history is read while it fits, a person is told; over the cap the read is cut, the cursor stays, and the named command ends it", async () => {
  const e = await env();
  const a = await e.repo.commit("a", { f: "1" });
  const b = await e.repo.commit("b", { f: "2" });
  setBaseCursor(e.r.store, PROJECT, null, "f".repeat(40));
  const rd = await e.r.deps.base.read();
  assert.deepEqual(rd.commits.map((c) => c.sha), [a, b]);
  assert.equal(rd.complete, true);
  assert.deepEqual(kinds(e.r), ["base-cursor-lost"]);
  const small = gitRevertSource({ store: e.r.store, project: PROJECT, gitDir: e.repo.dir, baseBranch: "main", notify: e.n.notice, maxCommits: 1 });
  const cut = await small.read();
  assert.equal(cut.complete, false);
  assert.equal(cursor(e.r), "f".repeat(40), "a cut read never moves it");
  const text = listNotices(e.r.store, PROJECT, 10).notices.find((x) => x.kind === "base-read-cut")?.text ?? "";
  assert.match(text, /kiln reverts reset-cursor --project <id>/);
  // The project's repositories live under the home: `projects/<id>/repos/mirror.git`.
  const home = e.r.dbPath.replace(/db\.sqlite$/, "");
  const mirror = await new Repo().init(`${home}projects/${PROJECT}/repos/mirror.git`);
  const m1 = await mirror.commit("one", { f: "1" });
  await mirror.commit(`Revert "one"\n\nThis reverts commit ${m1}.`, { f: "2" });
  e.r.store.createTask({ id: `${PROJECT}#9`, project: PROJECT, maxRuns: 3 });
  e.r.store.close();
  const { renameSync } = await import("node:fs");
  renameSync(e.r.dbPath, `${home}kiln.sqlite`);
  const kiln = async (...a: string[]): Promise<{ code: number; text: string }> => {
    const out: string[] = [];
    const code = await runCli(["reverts", "reset-cursor", "--project", PROJECT, "--home", home, ...a], { stdout: (s) => void out.push(s), stderr: (s) => void out.push(s) }, { env: { USER: "pat" }, cwd: "/nowhere", clock: () => new Date(0) });
    return { code, text: out.join("") };
  };
  const dry = await kiln();
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /ffffffffffffffffffffffffffffffffffffffff -> tip [0-9a-f]{40}: 2 commit\(s\) would not be read, 1 of them look like reverts\. Nothing was changed/);
  const peek = Store.open(`${home}kiln.sqlite`, { clock: () => new Date(0) });
  assert.equal(readBaseCursor(peek, PROJECT), "f".repeat(40), "without --yes nothing changed");
  peek.close();
  const done = await kiln("--yes");
  assert.equal(done.code, 0, done.text);
  assert.match(done.text, /Reset by pat at 1970-01-01T00:00:00\.000Z/);
  const reopened = Store.open(`${home}kiln.sqlite`, { clock: () => new Date(0) });
  assert.equal(readBaseCursor(reopened, PROJECT), undefined, "the next read starts at the tip");
  const acts = reopened.listEvents(`${PROJECT}#9`).filter((x) => x.type === "human.intervention").map((x) => x.payload as { kind: string; by: string });
  assert.deepEqual(acts.map((x) => x.kind), ["base_cursor_reset"], "the person's reset counts in the metrics, once");
  assert.equal(acts[0]?.by, "pat");
  reopened.close();
  await mirror.done();
  await e.repo.done();
});

test("a crash between the handling and advance: the next tick reads the same commit again, writes no second revert and then moves the cursor", async () => {
  const e = await env();
  const a = await e.repo.commit("a", { f: "1" });
  merged(e.r, "proj#1", "MERGED", a);
  await (await e.r.deps.base.read()).advance();
  const before = cursor(e.r);
  const msg = await e.repo.commit(revertOf(a), { f: "2" });
  const real = e.r.deps.base;
  let crash = true;
  e.r.deps.base = { contains: (s) => real.contains(s), read: async () => { const x = await real.read(); return { ...x, advance: async () => { if (crash) { crash = false; throw new Error("the process died"); } await x.advance(); } }; } };
  const t1 = await reconcileTick(e.r.deps);
  assert.ok(t1.findings.some((f) => f.phase === "revert" && f.code === "error"));
  assert.equal(cursor(e.r), before);
  await reconcileTick(e.r.deps);
  assert.equal(cursor(e.r), msg);
  const reverted = e.r.store.listEvents("proj#1").filter((x) => x.type === "task.reverted");
  assert.equal(reverted.length, 1);
  assert.equal(e.r.store.listEvents("proj#1").filter((x) => x.type === "task.transition" && (x.payload as { event: string }).event === "revert-detected").length, 1);
  await e.done();
});

test("two processes on one database: the one that read earlier cannot move the cursor back over the one that read later", async () => {
  const e = await env();
  await e.repo.commit("a", { f: "0" });
  await (await e.r.deps.base.read()).advance();
  const other = rig({}, e.r.dbPath);
  const slow = e.source();
  const fast = e.source(other.store);
  await e.repo.commit("c1", { f: "1" });
  const slowRead = await slow.read();
  const c2 = await e.repo.commit("c2", { f: "2" });
  const fastRead = await fast.read();
  await fastRead.advance();
  assert.equal(cursor(e.r), c2);
  await slowRead.advance();
  assert.equal(cursor(e.r), c2, "the stale advance changed nothing");
  other.cleanup();
  await e.done();
});

test("contains: only a commit of the base history is true; a blob, a tree, an absent sha and a commit of another branch are false; a short sha and no read yet throw", async () => {
  const e = await env();
  const a = await e.repo.commit("a", { f: "1" });
  const side = await e.repo.commit("side", { f: "2" }, { parent: a, branch: "other" });
  const src = e.r.deps.base as RevertSource;
  await assert.rejects(src.contains(a), (err: unknown) => err instanceof GitError && err.code === "INVALID_ARGUMENT", "before the first read the tip is not pinned");
  await src.read();
  const blob = (await runGit(["rev-parse", `${a}:f`], { gitDir: e.repo.dir })).stdout.toString().trim();
  const tree = (await runGit(["rev-parse", `${a}^{tree}`], { gitDir: e.repo.dir })).stdout.toString().trim();
  assert.equal(await src.contains(a), true);
  assert.equal(await src.contains(blob), false);
  assert.equal(await src.contains(tree), false);
  assert.equal(await src.contains("e".repeat(40)), false);
  assert.equal(await src.contains(side), false);
  await assert.rejects(src.contains(a.slice(0, 12)), (err: unknown) => err instanceof GitError && err.code === "INVALID_ARGUMENT");
  await e.done();
});

test("a message is cleaned (terminal escapes gone) and one over the cap is reported and not read; a failing refresh is a failed read that moves nothing", async () => {
  const e = await env();
  await e.repo.commit("a", { f: "0" });
  await (await e.r.deps.base.read()).advance();
  const esc = await e.repo.commit("hello \u001b[31mred\u001b[0m\u200b!", { f: "1" });
  const big = await e.repo.commitMessage("z".repeat(MAX_MESSAGE_BYTES + 10_000));
  const rd = await e.r.deps.base.read();
  assert.deepEqual(rd.commits.map((c) => c.sha), [esc, big]);
  assert.equal(rd.commits[0]?.message.trim(), "hello red!");
  assert.equal(rd.commits[1]?.message, "");
  assert.ok(kinds(e.r).includes("base-commit-too-large"));
  const failing = gitRevertSource({ store: e.r.store, project: PROJECT, gitDir: e.repo.dir, baseBranch: "main", notify: e.n.notice, refresh: async () => { throw new Error("fetch failed"); } });
  await assert.rejects(failing.read(), /fetch failed/);
  const before = cursor(e.r);
  const rep = await reconcileTick({ ...e.r.deps, base: failing });
  assert.ok(rep.findings.some((f) => f.code === "unknown-evidence" && f.phase === "revert"));
  assert.equal(cursor(e.r), before);
  await e.done();
});

test("contains uses the tip that read() pinned: a commit pushed after the read is not in the history this tick uses", async () => {
  const e = await env();
  await e.repo.commit("a", { f: "1" });
  const src = e.r.deps.base as RevertSource;
  await src.read();
  const late = await e.repo.commit("pushed after the read", { f: "2" });
  assert.equal(await src.contains(late), false);
  await src.read();
  assert.equal(await src.contains(late), true, "the next read pins the new tip");
  await e.done();
});

test("the first read tells a person from which commit the engine watches, and kiln status shows it", async () => {
  const e = await env();
  const a = await e.repo.commit("a", { f: "1" });
  await e.r.deps.base.read();
  const n = listNotices(e.r.store, PROJECT).notices;
  assert.deepEqual(n.map((x) => x.kind), ["base-baseline"]);
  assert.ok(n[0]!.text.includes(a) && /before this first read is not seen/.test(n[0]!.text));
  await e.r.deps.base.read();
  assert.equal(listNotices(e.r.store, PROJECT).notices[0]?.count, 2, "a repeat is the same row");
  const { noticeLines } = await import("../cli/status-notices.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(e.r.dbPath, { readOnly: true });
  assert.match(noticeLines(db).join("\n"), /base-baseline \(x2\): Kiln watches the base branch main for reverts from commit/);
  db.close();
  await e.done();
});
