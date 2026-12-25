import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_PENDING_REVERTS, addPendingRevert, listNotices } from "../store/index.ts";
import { gitRevertSource } from "./base-source.ts";
import { humanNotifier } from "./notify.ts";
import { Repo } from "./ports-testkit.ts";
import { MAX_TARGETS_PER_COMMIT } from "./revert-duty.ts";
import { PROJECT, rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";
import type { Signal } from "./types.ts";

/** A signal that dies once (the process crashes between the store write and the signal), then works. */
function dyingOnce(n: ReturnType<typeof humanNotifier>, kind: Signal["kind"]): (s: Signal) => void {
  let dead = false;
  return (s) => {
    if (s.kind === kind && !dead) { dead = true; throw new Error("the process died"); }
    n.signal(s);
  };
}

async function world() {
  const repo = await new Repo().init();
  const r = rig();
  const n = humanNotifier({ store: r.store, project: PROJECT, redact: (t) => t });
  r.deps.base = gitRevertSource({ store: r.store, project: PROJECT, gitDir: repo.dir, baseBranch: "main", notify: n.notice });
  return { repo, r, n, done: async () => { r.cleanup(); await repo.done(); } };
}
const kinds = (r: { store: Parameters<typeof listNotices>[0] }): string[] => listNotices(r.store, PROJECT, 50).notices.map((x) => x.kind).filter((k) => k !== "base-baseline");

test("a crash between storing a commit's many unmatched targets and the signal: the next tick signals again, so a person is told", async () => {
  const w = await world();
  const shas: string[] = [];
  for (let i = 0; i <= MAX_TARGETS_PER_COMMIT; i++) shas.push(await w.repo.commit(`c${i}`, { f: String(i) }));
  await (await w.r.deps.base.read()).advance();
  await w.repo.commit(shas.map((s) => `This reverts commit ${s}.`).join("\n"), { f: "x" });
  w.r.deps.signal = dyingOnce(w.n, "revert-unmatched");
  const t1 = await reconcileTick(w.r.deps);
  assert.ok(t1.findings.some((f) => f.phase === "revert" && f.code === "error"));
  assert.deepEqual(kinds(w.r), [], "nobody was told yet");
  await reconcileTick(w.r.deps);
  assert.deepEqual(kinds(w.r), ["revert-unmatched"]);
  await w.done();
});

test("a crash between the full list and the signal of the cap: the flag was not set, so the next tick signals again", async () => {
  const w = await world();
  const a = await w.repo.commit("a", { f: "1" });
  await (await w.r.deps.base.read()).advance();
  for (let i = 0; i < MAX_PENDING_REVERTS; i++) addPendingRevert(w.r.store, PROJECT, `pr:${i + 1}`);
  await w.repo.commit(`This reverts commit ${a}.`, { f: "2" });
  w.r.deps.signal = dyingOnce(w.n, "revert-cap");
  await reconcileTick(w.r.deps);
  assert.deepEqual(kinds(w.r), []);
  await reconcileTick(w.r.deps);
  assert.deepEqual(kinds(w.r), ["revert-cap"]);
  await reconcileTick(w.r.deps);
  assert.equal(listNotices(w.r.store, PROJECT).notices[0]?.count, 1, "once the flag is set a person is not told again");
  await w.done();
});
