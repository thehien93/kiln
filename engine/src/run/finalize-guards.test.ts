import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { PR_ERROR_CLASS, PrError } from "../pr/index.ts";
import type { PrErrorCode } from "../pr/index.ts";
import { MAX_PR_BODY_BYTES, MAX_PR_TITLE_CHARS } from "../pr/body.ts";
import { FakeGithub } from "../pr/test-fixtures.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { runGit } from "../git/index.ts";
import { fencedStore } from "./fenced-store.ts";
import { StoreError } from "../store/index.ts";
import { refTip } from "./facts.ts";
import { runTask } from "./loop.ts";
import { BRANCH, clientOf, closeAll, crashedAfterAccept, events } from "./finalize-kit.ts";
import { REF, TASK_ID, verdictOf } from "./test-kit.ts";
import type { Env } from "./test-kit.ts";
import { move } from "./transition.ts";

afterEach(closeAll);
type Client = ReturnType<typeof clientOf>;
async function again(e: Env, gh: FakeGithub, o: { wrap?: (c: Client) => Client; link?: () => Promise<void>; secrets?: string[]; hooks?: Parameters<typeof clientOf>[2] } = {}) {
  const c = clientOf(e, gh, o.hooks);
  e.deps.finalize = { client: o.wrap?.(c) ?? c, knownSecrets: o.secrets ?? [], ...(o.link === undefined ? {} : { linkTracker: o.link }) };
  return await runTask(e.deps);
}
const verdictFile = (e: Env): string => join(e.deps.dossier.root, String(readdirSync(e.deps.dossier.root, { recursive: true }).find((f) => String(f).endsWith("verdict.json"))));
const headOf = async (e: Env): Promise<string> => (await refTip(e.git.engineGit, REF))!;

describe("every PrError code ends by its own class", () => {
  for (const code of Object.keys(PR_ERROR_CLASS) as PrErrorCode[]) {
    test(code, async () => {
      const gh = new FakeGithub();
      const e = await crashedAfterAccept(gh);
      const end = await again(e, gh, { wrap: (c) => ({ ...c, listByBranch: async () => { throw new PrError(code, `${code} from the fake`); } }) });
      const kind = PR_ERROR_CLASS[code];
      if (kind === "infra") assert.deepEqual([end.status, end.reason], ["paused", "finalize_infra"], end.detail);
      else assert.deepEqual([end.status, end.reason], ["paused", kind], end.detail);
      assert.equal(events(e, "run.infra").length, kind === "infra" ? 1 : 0, "policy and config are not counted as infrastructure and not repeated");
      assert.equal(events(e, "finalize.needs_person").length, kind === "infra" ? 0 : 1, "a person is told, with the class as the reason");
      assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN", "the table has no row to BLOCKED from PR_OPEN for them");
    });
  }
});

describe("the accepted head is checked before a PR", () => {
  test("a missing or cut verdict file: no PR, one event for a person with a clean message, the same on every pass", async () => {
    for (const cut of [false, true]) {
      const gh = new FakeGithub();
      const e = await crashedAfterAccept(gh);
      if (cut) writeFileSync(verdictFile(e), readFileSync(verdictFile(e), "utf8").slice(0, 40));
      else rmSync(verdictFile(e));
      for (let i = 0; i < 3; i++) {
        const end = await again(e, gh);
        assert.deepEqual([end.status, end.reason], ["paused", "verdict_unusable"], end.detail);
        assert.doesNotMatch(end.detail, /\/|ENOENT|JSON/, "no host path and no raw error");
      }
      assert.equal(events(e, "finalize.needs_person").length, 1);
      assert.equal(gh.prs.length, 0);
      assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
    }
  });

  test("a verdict file rewritten to a reject: no PR, a person is told (the file and the events must agree)", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const finding = { criterion: "functional", severity: "critical", file: "a.ts", line: 1, description: "x", repro: "y" } as const;
    writeFileSync(verdictFile(e), JSON.stringify(verdictOf(await headOf(e), "reject", [finding])));
    const end = await again(e, gh);
    assert.deepEqual([end.status, end.reason], ["paused", "verdict_unusable"], end.detail);
    assert.match(end.detail, /says reject|invalid/);
    assert.equal(gh.prs.length, 0);
  });

  test("the verdict event of the accepting run must agree in decision and in head: a newer event of that run with another head, or a reject, stops the PR", async () => {
    for (const forged of [{ decision: "accept", headSha: "9".repeat(40), findings: 0 }, { decision: "reject", headSha: "", findings: 1 }]) {
      const gh = new FakeGithub();
      const e = await crashedAfterAccept(gh);
      const head = await headOf(e);
      const run = e.store.listEvents(TASK_ID).filter((x) => x.type === "eval.findings").at(-1)!.runId!;
      e.store.appendEvent({ taskId: TASK_ID, runId: run, type: "eval.verdict", payload: { ...forged, headSha: forged.headSha === "" ? head : forged.headSha } });
      const end = await again(e, gh);
      assert.deepEqual([end.status, end.reason], ["paused", "verdict_unusable"], `${forged.decision}: ${end.detail}`);
      assert.equal(gh.prs.length, 0);
    }
  });

  test("the branch of the engine moved after the accept while GitHub still holds the accepted head: no PR (the tip is compared, not only GitHub)", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const accepted = await headOf(e);
    gh.branches.set(BRANCH, accepted);
    await runGit(["update-ref", REF, await commitFiles(e.git.engineGit, { "a.txt": "one\n", "z.txt": "late\n" }, { parent: accepted, message: "late" })], { gitDir: e.git.engineGit });
    const end = await again(e, gh);
    assert.equal(end.status, "blocked", end.detail);
    assert.equal(gh.prs.length, 0);
    assert.equal((events(e, "task.transition").at(-1)!.payload as { event?: string }).event, "head-diverged");
  });

  const gradedOf = (e: Env, head: string): Record<string, unknown> => {
    const v = events(e, "run.verified").filter((x) => (x.payload as { sha?: string }).sha === head).at(-1);
    assert.ok(v !== undefined, "the loop recorded a graded verdict for the head");
    return { ...(v.payload as Record<string, unknown>) };
  };

  test("a head whose graded verify did not pass is never opened, even when the findings say accept", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const head = await headOf(e);
    e.store.appendEvent({ taskId: TASK_ID, type: "run.verified", payload: { ...gradedOf(e, head), passed: false, stage: "verify", reason: "later verify failed" } });
    const end = await again(e, gh);
    assert.deepEqual([end.status, end.reason], ["paused", "no_accepted_head"], end.detail);
    assert.equal(gh.prs.length, 0);
  });

  test("a verdict graded against another base is no verdict of this task: nothing is opened", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    e.deps.cfg = { ...e.deps.cfg, baseSha: "c".repeat(40) };
    const end = await again(e, gh);
    assert.deepEqual([end.status, end.reason], ["paused", "no_accepted_head"], end.detail);
    assert.equal(gh.prs.length, 0);
  });

  test("a recorded verify without `grading` does not count: nothing is opened for the head it names", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const accepted = await headOf(e);
    const bare = await commitFiles(e.git.engineGit, { "a.txt": "one\n", "y.txt": "ungraded\n" }, { parent: accepted, message: "ungraded head" });
    await runGit(["update-ref", REF, bare], { gitDir: e.git.engineGit });
    gh.branches.set(BRANCH, bare);
    const { grading: _g, ...ungraded }: Record<string, unknown> = { ...gradedOf(e, accepted), sha: bare };
    e.store.appendEvent({ taskId: TASK_ID, type: "run.verified", payload: ungraded });
    e.store.appendEvent({ taskId: TASK_ID, type: "eval.findings", payload: { decision: "accept", headSha: bare, text: "ok" } });
    const end = await again(e, gh);
    assert.deepEqual([end.status, end.reason], ["paused", "no_accepted_head"], end.detail);
    assert.equal(gh.prs.length, 0);
  });

  test("when the newest findings are not an accept, nothing is opened and a person is told", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    e.store.appendEvent({ taskId: TASK_ID, type: "eval.findings", payload: { decision: "reject", headSha: await headOf(e), text: "no" } });
    const end = await again(e, gh);
    assert.deepEqual([end.status, end.reason], ["paused", "no_accepted_head"], end.detail);
    assert.equal(gh.prs.length, 0);
  });
});

describe("a crash between the steps of Finalize", () => {
  test("after `pr.linked` and before `task.completed`: the next run neither opens nor tells again, and completes", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    let linked = 0;
    const real = e.deps.store;
    e.deps.store = fencedStore(e.store, (fn) => {
      if (events(e, "pr.linked").length > 0) throw new StoreError("LEASE_LOST", "died after pr.linked (test)");
      return fn();
    });
    await assert.rejects(again(e, gh, { link: async () => { linked++; } }), (err: unknown) => err instanceof StoreError && err.code === "LEASE_LOST");
    assert.equal(events(e, "pr.linked").length, 1);
    assert.equal(events(e, "task.completed").length, 0);
    e.deps.store = real;
    const end = await again(e, gh, { link: async () => { linked++; } });
    assert.equal(end.status, "done", end.detail);
    assert.equal(linked, 1, "a recorded link is never repeated");
    assert.equal(gh.prs.length, 1);
    assert.equal(events(e, "pr.opened").length, 1);
    assert.equal(events(e, "pr.linked").length, 1);
  });

  test("a cancel that arrives while the PR is being made: `pr.opened` is recorded for the reconciler to close it, the task is not completed, the ticket is not told", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    let linked = 0;
    const end = await again(e, gh, { link: async () => { linked++; }, hooks: { afterCreate: () => { move(e.deps, "ticket-cancelled"); } } });
    assert.deepEqual([end.status, end.reason], ["paused", "task_changed"], end.detail);
    assert.equal(e.store.getTask(TASK_ID)!.status, "CANCELLED");
    assert.equal(events(e, "task.completed").length, 0);
    assert.equal(events(e, "pr.opened").length, 1, "the reconciler closes the PR of a cancelled task from this event");
    assert.equal(linked, 0);
  });
});

describe("text from the ticket and the agent never acts on GitHub", () => {
  const rewriteTask = (e: Env, title: string, objective: string): void => {
    const yaml = readFileSync(join(e.deps.dossier.root, "task.yaml"), "utf8").replace(/^title: .*$/m, `title: ${JSON.stringify(title)}`).replace(/^objective: .*$/m, `objective: ${JSON.stringify(objective)}`);
    writeFileSync(join(e.deps.dossier.root, "task.yaml"), yaml);
  };

  test("`@name`, `Closes #1`, a very long title: the PR carries none of them live, and the sizes are bounded", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    rewriteTask(e, `Fix @octocat; Closes #1 ${"é".repeat(400)}`, "Resolves #2 and thanks @someone-else");
    const sent: { title: string; body: string }[] = [];
    const end = await again(e, gh, { wrap: (c) => ({ ...c, createDraft: async (i) => { sent.push({ title: i.title, body: i.body }); return await c.createDraft(i); } }) });
    assert.equal(end.status, "done", end.detail);
    const { title, body } = sent[0]!;
    for (const text of [title, body]) {
      assert.doesNotMatch(text, /@(octocat|someone)/);
      assert.doesNotMatch(text, /\b(close[sd]?|resolve[sd]?|fix(es|ed)?)\s*#\d/i);
      assert.doesNotMatch(text, /#\d/);
    }
    assert.ok(Array.from(title).length <= MAX_PR_TITLE_CHARS + "[kiln] ".length);
    assert.ok(Buffer.byteLength(body) <= MAX_PR_BODY_BYTES);
  });

  test("a known secret in the ticket text: no PR, a person is told (policy), and the secret is in no event", async () => {
    const gh = new FakeGithub();
    const e = await crashedAfterAccept(gh);
    const secret = "s3cr3t-token-0123456789abcdef";
    rewriteTask(e, `Use ${secret} here`, "do it");
    const end = await again(e, gh, { secrets: [secret] });
    assert.deepEqual([end.status, end.reason], ["paused", "policy"], end.detail);
    assert.equal(gh.prs.length, 0);
    assert.equal(JSON.stringify(e.store.listEvents(TASK_ID)).includes(secret), false);
    assert.equal(end.detail.includes(secret), false);
  });
});
