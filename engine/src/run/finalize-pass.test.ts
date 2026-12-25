import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { PrError } from "../pr/index.ts";
import { claimLease } from "../store/index.ts";
import { FakeGithub, sha } from "../pr/test-fixtures.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { runGit } from "../git/index.ts";
import { refTip } from "./facts.ts";
import { finalizeOnly, unfinalizedTasks } from "./finalize-pass.ts";
import { BRANCH, T0, closeAll, crashedAfterAccept, events, passInput } from "./finalize-kit.ts";
import { REF, TASK_ID } from "./test-kit.ts";
import { move } from "./transition.ts";

afterEach(closeAll);
const at = (ms: number) => () => new Date(T0 + ms);
const ran = (o: Awaited<ReturnType<typeof finalizeOnly>>) => (o.kind === "ran" ? o.end : undefined);

describe("Finalize alone, for a task that nobody runs", () => {
  test("a crash after the accept and before the PR: a new process lists the task and finishes it with one PR, one `pr.opened`, one `pr.linked`; nothing happens twice", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const linked: number[] = [];
    const p = passInput(e, gh, { link: async (n) => { linked.push(n); } });
    assert.deepEqual(unfinalizedTasks(p.store, "proj").tasks.map((t) => t.id), [TASK_ID]);
    const spent = [e.calls.agent.length, e.evalCalls.length];
    const out = await finalizeOnly(p);
    assert.equal(ran(out)?.status, "done", JSON.stringify(out));
    assert.equal(gh.prs.length, 1);
    assert.equal(events(e, "pr.opened").length, 1);
    assert.equal(events(e, "pr.linked").length, 1);
    assert.deepEqual(linked, [gh.prs[0]!.number]);
    assert.deepEqual([e.calls.agent.length, e.evalCalls.length], spent, "no agent, no evaluation: no money");
    assert.deepEqual(unfinalizedTasks(p.store, "proj").tasks, []);
    assert.deepEqual(await finalizeOnly(p), { kind: "skipped", reason: "finished" });
    assert.equal(gh.prs.length, 1);
  });

  test("only the tasks of the project asked for are listed: a PR_OPEN task of another project is not", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const other = { ...e.deps, cfg: { ...e.deps.cfg, task: { ...e.deps.cfg.task, task_id: "other#1" }, project: { ...e.deps.cfg.project, id: "other" } } };
    e.store.createTask({ id: "other#1", project: "other", maxRuns: 10 });
    for (const [name, ctx] of [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"]] as const) move(other, name, ctx);
    assert.equal(e.store.getTask("other#1")!.status, "PR_OPEN");
    const store = passInput(e, gh).store;
    assert.deepEqual(unfinalizedTasks(store, "proj").tasks.map((t) => t.id), [TASK_ID]);
    assert.deepEqual(unfinalizedTasks(store, "other").tasks.map((t) => t.id), ["other#1"]);
  });

  test("two processes at once: one finishes it, the other finds the task locked; one PR, one comment", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    let linked = 0;
    const gate = Promise.withResolvers<void>();
    const a = passInput(e, gh, { link: async () => { linked++; } });
    const inner = a.finalize.client;
    const slow = { ...inner, branchHead: async (b: string) => { await gate.promise; return await inner.branchHead(b); } };
    a.finalize = { ...a.finalize, client: slow };
    const b = passInput(e, gh, { link: async () => { linked++; } });
    const first = finalizeOnly(a);
    const second = await finalizeOnly(b);
    assert.deepEqual(second, { kind: "skipped", reason: "locked" });
    gate.resolve();
    assert.equal(ran(await first)?.status, "done");
    assert.equal(gh.prs.length, 1);
    assert.equal(linked, 1);
    assert.equal(events(e, "pr.opened").length, 1);
  });

  test("a task locked by `kiln run` or the reconciler is left alone", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const p = passInput(e, gh);
    const other = passInput(e, gh).store;
    for (const key of [`run:${TASK_ID}`, TASK_ID]) {
      const lock = other.acquireTaskLock(key);
      assert.deepEqual(await finalizeOnly(p), { kind: "skipped", reason: "locked" }, key);
      other.releaseTaskLock(lock);
    }
    assert.equal(gh.prs.length, 0);
    assert.equal(other.acquireTaskLock(`run:${TASK_ID}`).taskId, `run:${TASK_ID}`, "the locks were released after a skip");
  });

  test("a task whose worker still holds the lease (it went EVALUATING to PR_OPEN under it) is left to that worker", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh, (env) => {
      const accept = env.evalScript;
      env.evalScript = (head, n) => {
        const t = env.store.getTask(TASK_ID)!;
        claimLease(env.store, { taskId: TASK_ID, worker: "w-1", leaseMs: 3_600_000, expect: { status: t.status, stage: t.stage, version: t.version }, guard: () => null });
        return accept(head, n);
      };
    });
    assert.deepEqual(await finalizeOnly(passInput(e, gh)), { kind: "skipped", reason: "leased" });
    assert.equal(gh.prs.length, 0);
    assert.equal((await finalizeOnly({ ...passInput(e, gh), clock: at(2 * 3_600_000) })).kind, "ran", "an expired lease is no lease");
  });

  test("a foreign PR stays with a person: one event, not one per pass, and GitHub is not asked again inside the wait", async () => {
    const gh = new FakeGithub();
    gh.addPr({ headRef: BRANCH, author: "someone", headSha: sha(3) });
    const e = await crashedAfterAccept(gh);
    const seen: string[] = [];
    const p = passInput(e, gh, { hooks: { seen } });
    const first = ran(await finalizeOnly(p));
    assert.deepEqual([first?.status, first?.reason], ["paused", "foreign_pr"]);
    assert.equal(events(e, "finalize.needs_person").length, 1);
    const asked = seen.length;
    assert.equal((await finalizeOnly({ ...p, clock: at(60_000) })).kind, "skipped");
    assert.equal(seen.length, asked);
    for (const t of [6, 12, 18]) assert.equal(ran(await finalizeOnly({ ...p, clock: at(t * 60_000) }))?.reason, "foreign_pr");
    assert.equal(events(e, "finalize.needs_person").length, 1, "the same reason is written once");
    assert.equal(events(e, "pr.opened").length, 0);
    assert.equal(gh.prs.length, 1);
    assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
  });

  test("GitHub down: the backoff 10 s, 20 s, then the stuck marker and 5 min is read from the events, so a new process keeps it; then it opens the PR", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    let down = true;
    const seen: string[] = [];
    const mk = (clock: () => Date) => {
      const p = passInput(e, gh, { clock, hooks: { seen } });
      const ok = p.finalize.client;
      return { ...p, finalize: { ...p.finalize, client: { ...ok, listByBranch: async (b: string) => { seen.push("list"); if (down) throw new PrError("GITHUB_UNAVAILABLE", "GitHub answered 503", 503); return await ok.listByBranch(b); } } } };
    };
    const tries = async (s: number) => (await finalizeOnly(mk(at(s * 1000)))).kind;
    assert.equal(await tries(0), "ran");
    assert.equal(await tries(5), "skipped", "inside 10 s");
    assert.equal(await tries(10), "ran");
    assert.equal(await tries(29), "skipped", "inside 20 s");
    assert.equal(await tries(30), "ran");
    assert.equal(await tries(69), "skipped", "inside 40 s");
    assert.equal(await tries(70), "ran");
    assert.equal(await tries(149), "skipped", "inside 80 s");
    assert.equal(events(e, "run.infra").length, 4);
    assert.equal(events(e, "finalize.stuck").length, 0);
    assert.equal(await tries(150), "ran");
    assert.equal(events(e, "finalize.stuck").length, 1, "max_infra_retries (5) reached");
    assert.equal(events(e, "finalize.needs_person").length, 1);
    assert.equal(await tries(150 + 299), "skipped", "inside 5 min");
    down = false;
    assert.equal(await tries(150 + 300), "ran");
    assert.equal(gh.prs.length, 1);
    assert.equal(events(e, "pr.opened").length, 1);
  });

  test("a pause or a limit stops the pass before GitHub is asked, and writes nothing; a cancel leaves nothing to finish", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const seen: string[] = [];
    const p = passInput(e, gh, { hooks: { seen } });
    const before = JSON.stringify(e.store.listEvents(TASK_ID));
    e.setSwitch({ name: "pause", source: "test", at: "2026-01-01T00:00:00Z", by: "test" });
    assert.equal(ran(await finalizeOnly(p))?.reason, "kill_switch");
    e.setSwitch(undefined);
    const tight = { ...p, cfg: { ...p.cfg, limits: { ...p.cfg.limits, task_budget_usd: 0.0001 } } };
    assert.equal(ran(await finalizeOnly(tight))?.reason, "budget");
    assert.deepEqual(seen, []);
    assert.equal(JSON.stringify(e.store.listEvents(TASK_ID)), before);
    move(e.deps, "ticket-cancelled");
    assert.deepEqual(unfinalizedTasks(p.store, "proj").tasks, []);
    assert.deepEqual(await finalizeOnly(p), { kind: "skipped", reason: "not-pr-open" });
    assert.equal(gh.prs.length, 0);
  });

  test("the head moved in the meantime: no PR for it, the task is blocked with head-diverged (the engine's branch moved, GitHub still holds the accepted head)", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const accepted = (await refTip(e.git.engineGit, REF))!;
    gh.branches.set(BRANCH, accepted);
    const moved = await commitFiles(e.git.engineGit, { "a.txt": "one\n", "z.txt": "late\n" }, { parent: accepted, message: "late" });
    await runGit(["update-ref", REF, moved], { gitDir: e.git.engineGit });
    const out = await finalizeOnly(passInput(e, gh));
    assert.equal(ran(out)?.status, "blocked", JSON.stringify(out));
    assert.equal(e.store.getTask(TASK_ID)!.status, "BLOCKED");
    assert.equal(gh.prs.length, 0);
  });
});
