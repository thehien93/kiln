import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { dispatchNext } from "../scheduler/claim.ts";
import { makeDeps } from "../scheduler/testkit.ts";
import { merged, PROJECT, rig, sha } from "../reconciler/testkit.ts";
import type { Rig } from "../reconciler/testkit.ts";
import { reconcileTick } from "../reconciler/tick.ts";
import { MAX_PENDING_REVERTS, listPendingReverts, pendingCapReached } from "../store/index.ts";
import { runCli } from "./commands.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

const hex = (n: number): string => n.toString(16).padStart(40, "0");
const commit = (i: number, lines: string[]) => ({ sha: hex(900_000 + i), message: `Squash\n\n${lines.map((s) => `This reverts commit ${s}.`).join("\n")}` });

function home(): { dir: string; r: Rig } {
  const dir = mkdtempSync(join(tmpdir(), "kiln-reverts-"));
  const r = rig({}, join(dir, "kiln.sqlite"));
  cleanup.push(() => { r.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, r };
}

async function cli(dir: string, r: Rig, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runCli(["reverts", "--home", dir, ...args], { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; } } as never, { env: { KILN_USER: "alice" }, cwd: dir, clock: r.clock.now });
  return { code, out, err };
}

function dependents(r: Rig) {
  merged(r, "proj#5", "MERGED", sha(5));
  r.task("proj#6", "QUEUED");
  r.task("proj#7", "QUEUED");
  return makeDeps(r.store, { dependsOn: (t) => (t.id === "proj#6" ? ["proj#5"] : []) });
}

test("2000 real shas in ONE commit give one row, and the known merge in it is still matched", async () => {
  const { r } = home();
  merged(r, "proj#1", "MERGED", hex(1));
  const real = Array.from({ length: 2000 }, (_, i) => hex(10_000 + i));
  r.state.history = new Set([hex(1), ...real]);
  r.state.commits = [commit(1, [hex(1), ...real])];
  await reconcileTick(r.deps);
  const rows = listPendingReverts(r.store, PROJECT).map((p) => p.target);
  assert.deepEqual(rows, [`commit:${r.state.commits[0]!.sha}:2000`]);
  assert.deepEqual(r.store.listEvents("proj#1").filter((e) => e.type === "task.reverted").map((e) => e.payload), [{ sha: hex(1) }], "the known merge was matched first");
  assert.equal(r.signals.filter((s) => s.kind === "revert-unmatched").length, 1);
  assert.equal(pendingCapReached(r.store, PROJECT), false);
});

test("1001 commits with one real sha each reach the cap; the claim waits; `kiln reverts clear` lifts it; the dependent is claimed next tick", async () => {
  const { dir, r } = home();
  const deps = dependents(r);
  const shas = Array.from({ length: MAX_PENDING_REVERTS + 1 }, (_, i) => hex(50_000 + i));
  r.state.history = new Set([sha(5), ...shas]);
  r.state.commits = shas.map((s, i) => commit(i, [s]));
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.ok(pendingCapReached(r.store, PROJECT));
  assert.equal(listPendingReverts(r.store, PROJECT).length, MAX_PENDING_REVERTS);
  assert.deepEqual(r.signals.filter((s) => s.kind === "revert-cap"), [{ kind: "revert-cap", command: "kiln reverts" }], "once");

  const first = dispatchNext(deps, "w1");
  assert.equal(first.claimed?.task.id, "proj#7", "a task without dependencies still runs");
  const waiting = first.skipped.find((s) => s.taskId === "proj#6");
  assert.match(waiting?.detail ?? "", /kiln reverts clear/, "the waiting reason names the command");
  assert.equal(dispatchNext(deps, "w2").claimed, null);

  const listed = await cli(dir, r);
  assert.equal(listed.code, 0);
  assert.match(listed.out, /1000 row\(s\)/);
  assert.match(listed.out, /FULL/);

  const cleared = await cli(dir, r, "clear", "--project", PROJECT, "--all");
  assert.equal(cleared.code, 0, cleared.err);
  assert.match(cleared.out, /cleared 1000 row\(s\).*by alice/);
  assert.equal(pendingCapReached(r.store, PROJECT), false, "the cap is lifted");
  const intervention = r.store.listEvents("proj#5").concat(r.store.listEvents("proj#6")).find((e) => e.type === "human.intervention");
  assert.deepEqual(intervention && { ...(intervention.payload as object) }, { kind: "reverts_cleared", by: "alice", at: (intervention?.payload as { at: string }).at, cleared: 1000, remaining: 0 });

  const again = await cli(dir, r, "clear", "--project", PROJECT, "--all");
  assert.equal(again.code, 0);
  assert.match(again.out, /nothing to clear/);

  assert.equal(dispatchNext(deps, "w3").claimed?.task.id, "proj#6", "claimed at the next tick");
});

test("clear needs a project and targets, a named commit clears only its row, and a held lock is answered clearly", async () => {
  const { dir, r } = home();
  r.state.history = new Set([hex(1), ...Array.from({ length: 30 }, (_, i) => hex(70_000 + i))]);
  r.state.commits = [commit(1, Array.from({ length: 30 }, (_, i) => hex(70_000 + i))), commit(2, [hex(1)])];
  await reconcileTick(r.deps);
  assert.equal(listPendingReverts(r.store, PROJECT).length, 2);
  assert.equal((await cli(dir, r, "clear")).code, 2);
  assert.equal((await cli(dir, r, "clear", "--project", PROJECT)).code, 2);
  const lock = r.store.acquireTaskLock(`reverts:${PROJECT}`);
  const held = await cli(dir, r, "clear", "--project", PROJECT, "--all");
  assert.equal(held.code, 1);
  assert.match(held.err, /another/);
  r.store.releaseTaskLock(lock);
  const one = await cli(dir, r, "clear", "--project", PROJECT, hex(900_001));
  assert.equal(one.code, 0, one.err);
  assert.equal(listPendingReverts(r.store, PROJECT).length, 1, "only the row of that commit went");
});

test("`kiln reverts clear` refuses an argument that is not a commit sha or a listed target, with exit 2 and no write", async () => {
  const { dir, r } = home();
  r.state.commits = [commit(1, [hex(111)])];
  await reconcileTick(r.deps);
  const before = listPendingReverts(r.store, PROJECT).length;
  assert.ok(before > 0);
  for (const bad of ["nothing", "HEAD", "zz12345", "abc", "../x", "main", "0123456789abcdef0123456789abcdef0123456789a", "sha:xyz"]) {
    const out = await cli(dir, r, "clear", "--project", PROJECT, bad);
    assert.equal(out.code, 2, `${bad}: ${out.out}`);
    assert.match(out.err, /is not a commit sha/);
    assert.ok(!out.out.includes("nothing to clear"));
  }
  assert.equal(listPendingReverts(r.store, PROJECT).length, before, "nothing was cleared");
});

const HEX_A = "1234567" + "a".repeat(33);
const HEX_B = "9999999" + "1234567" + "b".repeat(26); // holds 1234567 in the middle, not at the start
const HEX_C = "1234567" + "c".repeat(33); // starts like HEX_A

test("a sha prefix matches only the START of a commit: the text in the middle of another sha clears nothing of it", async () => {
  const { dir, r } = home();
  r.state.commits = [commit(1, [HEX_A, HEX_B])];
  await reconcileTick(r.deps);
  const before = listPendingReverts(r.store, PROJECT).map((x) => x.target).sort();
  assert.equal(before.length, 2, before.join());
  const out = await cli(dir, r, "clear", "--project", PROJECT, "1234567");
  assert.equal(out.code, 0, out.err);
  const left = listPendingReverts(r.store, PROJECT).map((x) => x.target);
  assert.deepEqual(left.map((t) => t.includes(HEX_B)), [true], `only the row that starts with 1234567 was cleared; left: ${left.join()}`);
});

test("a prefix that fits two different commits is refused with both listed, and nothing is cleared", async () => {
  const { dir, r } = home();
  r.state.commits = [commit(1, [HEX_A, HEX_C])];
  await reconcileTick(r.deps);
  const before = listPendingReverts(r.store, PROJECT).length;
  const out = await cli(dir, r, "clear", "--project", PROJECT, "1234567");
  assert.equal(out.code, 1);
  assert.match(out.err, /fits 2 different commits/);
  assert.ok(out.err.includes(HEX_A) && out.err.includes(HEX_C));
  assert.equal(listPendingReverts(r.store, PROJECT).length, before);
  const exact = await cli(dir, r, "clear", "--project", PROJECT, HEX_A.slice(0, 20));
  assert.equal(exact.code, 0, exact.err);
  assert.equal(listPendingReverts(r.store, PROJECT).length, before - 1);
});

test("a well-formed sha that no row holds is an error too (a typo must not look like a success)", async () => {
  const { dir, r } = home();
  r.state.commits = [commit(1, [HEX_A])];
  await reconcileTick(r.deps);
  const none = await cli(dir, r, "clear", "--project", PROJECT, "ffffffffffff");
  assert.equal(none.code, 1);
  assert.match(none.err, /no row holds/);
});
