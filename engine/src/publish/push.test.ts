import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { runGit } from "../git/index.ts";
import { Store } from "../store/index.ts";
import { CLEAN, MARKER, scanner } from "./fixtures/refs.ts";
import { PublishError } from "./errors.ts";
import { pushBranch, type PushRequest, type PushResult, type PushStore } from "./push.ts";

const child = fileURLToPath(new URL("./test-child.ts", import.meta.url));
const REF = "refs/heads/kiln/T-1";
const PROJECT = "proj";
const TREE = { "README.md": "hi", src: { "a.ts": "1" } };
const dirs: string[] = [];
const stores: Store[] = [];
after(async () => {
  for (const s of stores) s.close();
  await cleanup(...dirs);
});

interface Fx {
  git: string;
  remote: string;
  base: string;
  store: Store;
  storePath: string;
  req: (head: string, over?: Partial<PushRequest>) => PushRequest;
}

async function fixture(): Promise<Fx> {
  const root = await tmp();
  dirs.push(root);
  const git = await initBare(join(root, "engine.git"));
  const remote = await initBare(join(root, "remote.git"));
  const base = await commitFiles(git, TREE, { branch: "main" });
  const storePath = join(root, "store.sqlite");
  const store = Store.open(storePath, { clock: () => new Date() });
  stores.push(store);
  const req = (head: string, over: Partial<PushRequest> = {}): PushRequest => ({
    project: PROJECT, engineGit: git, remoteUrl: remote, ref: REF, head, base, scanner: CLEAN, ...over,
  });
  return { git, remote, base, store, storePath, req };
}

async function remoteRef(remote: string, ref = REF): Promise<string | null> {
  const r = await runGit(["rev-parse", "--verify", "--quiet", ref], { gitDir: remote, okExitCodes: [1] });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

async function work(fx: Fx, n: number, parent?: string): Promise<string> {
  return await commitFiles(fx.git, { ...TREE, src: { "a.ts": `v${n}` } }, { parent: parent ?? fx.base, date: `2026-02-0${n}T00:00:00Z` });
}

function status(r: PushResult): string {
  return r.status;
}

describe("pushBranch", () => {
  test("a new ref pushes with an empty lease and records the push", async () => {
    const fx = await fixture();
    const head = await work(fx, 1);
    const r = await pushBranch(fx.store, "t", fx.req(head));
    assert.deepEqual(r, { status: "pushed", head, previous: null, reconcile: "clean" });
    assert.equal(await remoteRef(fx.remote), head);
    assert.deepEqual(fx.store.getPushState(PROJECT, REF), { project: PROJECT, ref: REF, pendingPushSha: null, lastPushedSha: head });
  });

  test("an update uses the last pushed sha as the lease", async () => {
    const fx = await fixture();
    const h1 = await work(fx, 1);
    await pushBranch(fx.store, "t", fx.req(h1));
    const h2 = await work(fx, 2, h1);
    const r = await pushBranch(fx.store, "t", fx.req(h2));
    assert.deepEqual(r, { status: "pushed", head: h2, previous: h1, reconcile: "clean" });
    assert.equal(await remoteRef(fx.remote), h2);
  });

  test("a rewritten history (rebase) is a normal lease push", async () => {
    const fx = await fixture();
    const h1 = await work(fx, 1);
    await pushBranch(fx.store, "t", fx.req(h1));
    const rebased = await commitFiles(fx.git, { ...TREE, src: { "a.ts": "rebased" } }, { parent: fx.base, date: "2026-03-01T00:00:00Z" });
    assert.equal(status(await pushBranch(fx.store, "t", fx.req(rebased))), "pushed");
    assert.equal(await remoteRef(fx.remote), rebased);
  });

  test("pushing the head the remote already has is a no-op", async () => {
    const fx = await fixture();
    const head = await work(fx, 1);
    await pushBranch(fx.store, "t", fx.req(head));
    const r = await pushBranch(fx.store, "t", fx.req(head));
    assert.deepEqual(r, { status: "unchanged", head, reconcile: "clean" });
  });

  test("a head someone else put on the remote is foreign, and is never adopted", async () => {
    const fx = await fixture();
    const h1 = await work(fx, 1);
    await pushBranch(fx.store, "t", fx.req(h1));
    const person = await commitFiles(fx.remote, { x: "person" }, { branch: "kiln/T-1" });
    const h2 = await work(fx, 2, h1);
    const r = await pushBranch(fx.store, "t", fx.req(h2));
    assert.equal(r.status, "foreign");
    assert.equal(r.status === "foreign" && r.remoteHead, person);
    assert.equal(await remoteRef(fx.remote), person, "remote untouched");
    assert.equal(fx.store.getPushState(PROJECT, REF).lastPushedSha, h1, "state not adopted");
    // and it stays foreign on every later call
    assert.equal(status(await pushBranch(fx.store, "t", fx.req(h2))), "foreign");
  });

  test("a branch that is on the remote but was never pushed by the engine is foreign", async () => {
    const fx = await fixture();
    const person = await commitFiles(fx.remote, { x: "person" }, { branch: "kiln/T-1" });
    const r = await pushBranch(fx.store, "t", fx.req(await work(fx, 1)));
    assert.equal(r.status, "foreign");
    assert.equal(await remoteRef(fx.remote), person);
  });

  test("a ref that vanished from the remote is missing", async () => {
    const fx = await fixture();
    const h1 = await work(fx, 1);
    await pushBranch(fx.store, "t", fx.req(h1));
    await runGit(["update-ref", "-d", REF], { gitDir: fx.remote });
    const r = await pushBranch(fx.store, "t", fx.req(await work(fx, 2, h1)));
    assert.equal(r.status, "missing");
    assert.equal(await remoteRef(fx.remote), null, "not recreated");
  });

  test("a person pushing between the read and the push fails the lease and keeps their commit", async () => {
    const fx = await fixture();
    const h1 = await work(fx, 1);
    await pushBranch(fx.store, "t", fx.req(h1));
    const person = await commitFiles(fx.remote, { x: "person" });
    const racing: PushStore = {
      reconcilePush: (p, r, h) => fx.store.reconcilePush(p, r, h),
      promotePush: (p, r) => fx.store.promotePush(p, r),
      withTaskLock: (id, fn) => fx.store.withTaskLock(id, fn),
      beginPush: (p, r, s) => {
        // Runs after the remote head was read and before git push.
        execFileSync("git", ["-C", fx.remote, "update-ref", REF, person], { env: { PATH: process.env["PATH"] ?? "" } });
        return fx.store.beginPush(p, r, s);
      },
    };
    const h2 = await work(fx, 2, h1);
    const r = await pushBranch(racing, "t", fx.req(h2));
    assert.equal(r.status, "lease_failed");
    assert.equal(r.status === "lease_failed" && r.remoteHead, person);
    assert.equal(await remoteRef(fx.remote), person, "the person's commit is still there");
    assert.equal(fx.store.getPushState(PROJECT, REF).lastPushedSha, h1);
    assert.equal(status(await pushBranch(fx.store, "t", fx.req(h2))), "foreign");
    assert.equal(await remoteRef(fx.remote), person);
  });

  test("a person creating a new ref between the read and the push fails the empty lease", async () => {
    const fx = await fixture();
    const person = await commitFiles(fx.remote, { x: "person" });
    const racing: PushStore = {
      reconcilePush: (p, r, h) => fx.store.reconcilePush(p, r, h),
      promotePush: (p, r) => fx.store.promotePush(p, r),
      withTaskLock: (id, fn) => fx.store.withTaskLock(id, fn),
      beginPush: (p, r, s) => {
        execFileSync("git", ["-C", fx.remote, "update-ref", REF, person], { env: { PATH: process.env["PATH"] ?? "" } });
        return fx.store.beginPush(p, r, s);
      },
    };
    const r = await pushBranch(racing, "t", fx.req(await work(fx, 1)));
    assert.equal(r.status, "lease_failed");
    assert.equal(await remoteRef(fx.remote), person);
  });
});

async function runUntilKilled(fx: Fx, killAt: string, head: string): Promise<void> {
  const marker = join(fx.git, "..", `marker-${killAt}`);
  const proc = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", child, killAt, fx.storePath, fx.git, fx.remote, PROJECT, REF, head, fx.base, marker],
    { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "ignore", "inherit"] },
  );
  const exited = new Promise<void>((res) => proc.on("exit", () => res()));
  for (let i = 0; i < 400 && !existsSync(marker); i++) await sleep(50);
  assert.ok(existsSync(marker), "child never reached the kill point");
  proc.kill("SIGKILL");
  await exited; // reaped: a zombie would still look alive to the lock
}

describe("crash recovery (real child, SIGKILL)", () => {
  test("killed after the pending write and before the push: next call clears it and pushes", async () => {
    const fx = await fixture();
    const head = await work(fx, 1);
    await runUntilKilled(fx, "after-begin", head);
    assert.equal(await remoteRef(fx.remote), null, "nothing was pushed");
    assert.equal(fx.store.getPushState(PROJECT, REF).pendingPushSha, head);
    const r = await pushBranch(fx.store, "t", fx.req(head));
    assert.deepEqual(r, { status: "pushed", head, previous: null, reconcile: "cleared" });
    assert.equal(await remoteRef(fx.remote), head);
    assert.equal(fx.store.getPushState(PROJECT, REF).pendingPushSha, null);
  });

  test("killed after the push and before the promotion: next call promotes, not foreign", async () => {
    const fx = await fixture();
    const head = await work(fx, 1);
    await runUntilKilled(fx, "before-promote", head);
    assert.equal(await remoteRef(fx.remote), head, "the push landed");
    const before = fx.store.getPushState(PROJECT, REF);
    assert.equal(before.pendingPushSha, head);
    assert.equal(before.lastPushedSha, null);
    const r = await pushBranch(fx.store, "t", fx.req(head));
    assert.deepEqual(r, { status: "unchanged", head, reconcile: "promoted" });
    assert.deepEqual(fx.store.getPushState(PROJECT, REF), { project: PROJECT, ref: REF, pendingPushSha: null, lastPushedSha: head });
  });

  test("killed after the push, then a newer head: promote first, then lease on the promoted sha", async () => {
    const fx = await fixture();
    const h1 = await work(fx, 1);
    await runUntilKilled(fx, "before-promote", h1);
    const h2 = await work(fx, 2, h1);
    const r = await pushBranch(fx.store, "t", fx.req(h2));
    assert.deepEqual(r, { status: "pushed", head: h2, previous: h1, reconcile: "promoted" });
    assert.equal(await remoteRef(fx.remote), h2);
  });

  test("killed after the pending write, and a person pushed meanwhile: foreign, not adopted", async () => {
    const fx = await fixture();
    const head = await work(fx, 1);
    await runUntilKilled(fx, "after-begin", head);
    const person = await commitFiles(fx.remote, { x: "person" }, { branch: "kiln/T-1" });
    const r = await pushBranch(fx.store, "t", fx.req(head));
    assert.equal(r.status, "foreign");
    assert.equal(await remoteRef(fx.remote), person);
  });
});

describe("what may be pushed", () => {
  const bad = [
    "refs/tags/v1", "refs/heads/main", "refs/heads/kiln-grade/T-1", "refs/heads/kiln/", "refs/heads/kiln",
    "refs/heads/kilnx/T-1", "kiln/T-1", "refs/heads/kiln/T-1:refs/heads/main", "+refs/heads/kiln/T-1",
    "refs/heads/kiln/../main", "", ":refs/heads/kiln/T-1", "refs/heads/kiln/T 1",
  ];
  for (const ref of bad) {
    test(`refuses ref ${JSON.stringify(ref)}`, async () => {
      const fx = await fixture();
      const head = await work(fx, 1);
      await assert.rejects(pushBranch(fx.store, "t", fx.req(head, { ref })), (e: unknown) => e instanceof Error && /ref/i.test(e.message));
      assert.equal(await remoteRef(fx.remote, "refs/heads/main"), null);
      assert.equal(await remoteRef(fx.remote, REF), null);
      assert.equal(fx.store.getPushState(PROJECT, ref).pendingPushSha, null);
    });
  }

  test("refuses a head that is not a full sha (no deletion, no revision expression)", async () => {
    const fx = await fixture();
    const head = await work(fx, 1);
    await pushBranch(fx.store, "t", fx.req(head));
    for (const h of ["0".repeat(40), "", "HEAD", head.slice(0, 12), `${head}^`]) {
      await assert.rejects(pushBranch(fx.store, "t", fx.req(h)));
    }
    assert.equal(await remoteRef(fx.remote), head, "the remote ref is still there");
  });

  test("only the one ref is created on the remote", async () => {
    const fx = await fixture();
    await runGit(["tag", "v1", fx.base], { gitDir: fx.git });
    await pushBranch(fx.store, "t", fx.req(await work(fx, 1)));
    const refs = (await runGit(["for-each-ref", "--format=%(refname)"], { gitDir: fx.remote })).stdout.toString().trim();
    assert.equal(refs, REF);
  });
});

describe("guards run before anything leaves the machine", () => {
  async function untouched(fx: Fx): Promise<void> {
    assert.equal(await remoteRef(fx.remote), null);
    const s = fx.store.getPushState(PROJECT, REF);
    assert.equal(s.pendingPushSha, null);
    assert.equal(s.lastPushedSha, null);
  }

  test("a workflow in the push blocks it, even when a later commit removes it", async () => {
    const fx = await fixture();
    const c1 = await commitFiles(fx.git, { ...TREE, ".github": { workflows: { "x.yml": "on: push" } } }, { parent: fx.base });
    const head = await commitFiles(fx.git, TREE, { parent: c1, date: "2026-02-02T00:00:00Z" });
    await assert.rejects(pushBranch(fx.store, "t", fx.req(head)), (e: unknown) => e instanceof PublishError && e.code === "CI_PATH_BLOCKED");
    await untouched(fx);
  });

  test("a secret blocks the push, including one in a WIP commit that a later commit removes", async () => {
    const fx = await fixture();
    const wip = await commitFiles(fx.git, { ...TREE, "k.txt": "KILNFAKESECRET_Q7Z1X9\n" }, { parent: fx.base });
    const head = await commitFiles(fx.git, TREE, { parent: wip, date: "2026-02-02T00:00:00Z" });
    await assert.rejects(pushBranch(fx.store, "t", fx.req(head, { scanner: MARKER })), (e: unknown) => e instanceof PublishError && e.code === "SECRET_FOUND");
    await untouched(fx);
  });

  test("commits already on the remote are not scanned again", async () => {
    const fx = await fixture();
    const log = (n: number): string => join(fx.git, "..", `scan-${n}.log`);
    const calls = (n: number): string[] => readFileSync(log(n), "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")[0]!);
    const h1 = await work(fx, 1);
    await pushBranch(fx.store, "t", fx.req(h1, { scanner: scanner("markerScan", { logFile: log(1) }) }));
    const h2 = await work(fx, 2, h1);
    await pushBranch(fx.store, "t", fx.req(h2, { scanner: scanner("markerScan", { logFile: log(2) }) }));
    assert.equal(calls(1).filter((p) => p === "(commit message)").length, 1);
    assert.equal(calls(2).filter((p) => p === "(commit message)").length, 1, "only the new commit's object");
    assert.equal(calls(2).filter((p) => p === "src/a.ts").length >= 1, true);
  });
});

describe("lock", () => {
  test("a task locked by a live holder is not pushed", async () => {
    const fx = await fixture();
    const lock = fx.store.acquireTaskLock("t");
    await assert.rejects(pushBranch(fx.store, "t", fx.req(await work(fx, 1))), (e: unknown) => (e as { code?: string }).code === "LOCK_HELD");
    fx.store.releaseTaskLock(lock);
    assert.equal(await remoteRef(fx.remote), null);
  });
});
