import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { RunInput } from "../adapters/agent/index.ts";
import { PrError } from "../pr/index.ts";
import { FakeGithub, sha } from "../pr/test-fixtures.ts";
import type { PrClient } from "../pr/index.ts";
import { refTip } from "./facts.ts";
import { runTask } from "./loop.ts";
import { PR_LINKED_EVENT, PR_OPENED_EVENT } from "./finalize.ts";
import { REF, TASK_ID, handoffOf, makeEnv, resultOf, verdictOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const BRANCH = REF.replace("refs/heads/", "");
const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const finishAll = (i: RunInput) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
const events = (e: Env, type: string) => e.store.listEvents(TASK_ID).filter((x) => x.type === type);

/** GitHub holds the branch at what the engine's own git holds (the real push is not part of this test). */
function clientOf(e: Env, gh: FakeGithub, hooks: { afterCreate?: () => void } = {}): PrClient {
  const real = gh.client();
  return {
    ...real,
    branchHead: async () => {
      const tip = await refTip(e.git.engineGit, REF);
      if (tip !== null && !gh.branches.has(BRANCH)) gh.branches.set(BRANCH, tip);
      return gh.branches.get(BRANCH);
    },
    createDraft: async (i) => {
      const pr = await real.createDraft(i);
      hooks.afterCreate?.();
      return pr;
    },
  };
}

async function env(gh: FakeGithub, link?: (n: number) => Promise<void>, hooks: { afterCreate?: () => void } = {}): Promise<Env> {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  e.script = finishAll as Script;
  e.deps.finalize = {
    client: clientOf(e, gh, hooks), knownSecrets: [],
    ...(link === undefined ? {} : { linkTracker: async (pr: { number: number }) => await link(pr.number) }),
  };
  return e;
}

describe("Finalize opens the draft PR after the accept", () => {
  test("one draft PR for the accepted head, `pr.opened` once, the tracker told once, the end is done", async () => {
    const gh = new FakeGithub();
    const linked: number[] = [];
    const e = await env(gh, async (n) => { linked.push(n); });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
    assert.equal(gh.prs.length, 1);
    assert.equal(gh.prs[0]!.draft, true);
    assert.equal(gh.prs[0]!.headSha, await refTip(e.git.engineGit, REF));
    assert.equal(events(e, PR_OPENED_EVENT).length, 1);
    assert.deepEqual(events(e, PR_OPENED_EVENT)[0]!.payload, { number: gh.prs[0]!.number, url: `https://github.com/acme/app/pull/${gh.prs[0]!.number}`, headSha: gh.prs[0]!.headSha });
    assert.deepEqual(linked, [gh.prs[0]!.number]);
    assert.equal(events(e, PR_LINKED_EVENT).length, 1);
    assert.equal(e.evalCalls.length, 1);
  });

  test("a crash after the PR was created and before `pr.opened`: the next run finds the PR, writes the event once, makes no second PR", async () => {
    const gh = new FakeGithub();
    const linked: number[] = [];
    let e!: Env;
    e = await env(gh, async (n) => { linked.push(n); }, { afterCreate: () => e.loseLease() });
    await assert.rejects(runTask(e.deps), (err: unknown) => (err as { code?: string }).code === "LEASE_LOST");
    assert.equal(gh.prs.length, 1);
    assert.equal(events(e, PR_OPENED_EVENT).length, 0);
    e.regainLease();
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.equal(gh.prs.length, 1, "no second PR");
    assert.equal(events(e, PR_OPENED_EVENT).length, 1);
    assert.deepEqual(linked, [gh.prs[0]!.number]);
    assert.equal(e.evalCalls.length, 1, "the verdict is not asked for again");
  });

  test("a crash after `pr.opened` and before the tracker was told: the next run tells it, once, and the PR stays one", async () => {
    const gh = new FakeGithub();
    let calls = 0;
    const e = await env(gh, async () => { calls++; if (calls === 1) throw new TypeError("the engine died here"); });
    await assert.rejects(runTask(e.deps), TypeError);
    assert.equal(events(e, PR_OPENED_EVENT).length, 1);
    assert.equal(events(e, PR_LINKED_EVENT).length, 0);
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.equal(gh.prs.length, 1);
    assert.equal(events(e, PR_OPENED_EVENT).length, 1);
    assert.equal(events(e, PR_LINKED_EVENT).length, 1);
    assert.equal(calls, 2, "the tracker call is repeated once (it is idempotent by its marker); a recorded link is never repeated");
    await runTask(e.deps);
    assert.equal(calls, 2);
  });

  test("head-diverged goes to a person with its reason and opens nothing", async () => {
    const gh = new FakeGithub();
    gh.branches.set(BRANCH, sha(9));
    const e = await env(gh);
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.equal(e.store.getTask(TASK_ID)!.status, "BLOCKED");
    assert.equal(gh.prs.length, 0);
    assert.equal(events(e, PR_OPENED_EVENT).length, 0);
    assert.equal((events(e, "task.transition").at(-1)!.payload as { reason?: string }).reason, "head-diverged");
  });

  test("a PR that a person opened on the task branch is `foreign-pr`: the task stays PR_OPEN (not marked head-diverged), a person sees the event with the reason, nothing is recorded as ours", async () => {
    const gh = new FakeGithub();
    gh.addPr({ headRef: BRANCH, author: "someone", headSha: sha(3) });
    const e = await env(gh);
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["paused", "foreign_pr"], end.detail);
    assert.match(end.detail, /not the engine's/);
    assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
    assert.equal(events(e, "task.transition").filter((x) => (x.payload as { reason?: string }).reason === "head-diverged").length, 0);
    assert.equal(events(e, "finalize.needs_person").length, 1);
    await runTask(e.deps);
    assert.equal(events(e, "finalize.needs_person").length, 1, "the same reason is not written twice");
    assert.equal(events(e, PR_OPENED_EVENT).length, 0);
    assert.equal(gh.prs.length, 1, "no second PR");
  });

  test("a pause set after the accept: no PR is opened, and the next run without the pause opens it", async () => {
    const gh = new FakeGithub();
    const e = await env(gh);
    e.evalScript = (head) => {
      e.setSwitch({ name: "pause", source: "test", at: "2026-01-01T00:00:00Z", by: "test" });
      return { kind: "verdict", verdict: verdictOf(head, "accept"), healthchecks: 1, cleanupFailed: false };
    };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["paused", "kill_switch"]);
    assert.equal(gh.prs.length, 0);
    e.setSwitch(undefined);
    assert.equal((await runTask(e.deps)).status, "done");
    assert.equal(gh.prs.length, 1);
  });

  test("GitHub being down is counted, backed off and bounded in one pass: paused with the event, the task stays PR_OPEN, the next pass tries again and opens the PR", async () => {
    const gh = new FakeGithub();
    const e = await env(gh);
    const ok = e.deps.finalize!.client;
    let down = true;
    e.deps.finalize = { ...e.deps.finalize!, client: { ...ok, listByBranch: async (b) => { if (down) throw new PrError("GITHUB_UNAVAILABLE", "GitHub answered 503", 503); return await ok.listByBranch(b); } } };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["paused", "finalize_infra"], end.detail);
    assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
    assert.equal(events(e, "task.transition").filter((x) => (x.payload as { reason?: string }).reason === "head-diverged").length, 0);
    assert.equal(gh.prs.length, 0);
    assert.equal(events(e, "run.infra").length, e.deps.cfg.limits.max_infra_retries);
    assert.ok(e.calls.sleeps.length >= 1, "backed off between the tries");
    assert.equal(events(e, "finalize.needs_person").length, 1);
    down = false;
    const again = await runTask(e.deps);
    assert.equal(again.status, "done", again.detail);
    assert.equal(gh.prs.length, 1);
  });
});
