// Week 4 acceptance, the Reconciler tests of spec section 11, through the production `kiln start`: a real process with the real intake, loop, Finalize and
// reconciler over the store. Only GitHub (a file-backed fake, edited between two runs of the engine the way a person edits it) and the model are fake.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { listEngineEvents } from "../../src/store/engine-events.ts";
import { runCli } from "../../src/cli/commands.ts";
import { readNet, ticket } from "../../src/start/fake-net.ts";
import { PROJECT, lines, reader, rig, start, status, stopAndExpect, wait } from "../../src/start/process-kit.ts";
import type { Rig } from "../../src/start/process-kit.ts";
import { TASK_ID, accepted, asPerson, issueOf, pullOf } from "./accepted-kit.ts";

const OTHER = "e".repeat(40);
const MERGE = "d".repeat(40);
const net = (r: Rig) => readNet(r.net);
const task = (r: Rig, id: string) => { const s = reader(r); try { return s.getTask(id); } finally { s.close(); } };
const eventsOf = (r: Rig, id: string) => { const s = reader(r); try { return s.listEvents(id); } finally { s.close(); } };

/** The engine runs once: the accepted task gets its draft PR and the ticket its link, and the engine stops. */
async function withOpenPr(): Promise<Rig> {
  const r = await accepted();
  const c = start(r);
  await wait("the PR is open and linked", () => (net(r).pulls ?? []).length === 1 && eventsOf(r, TASK_ID).some((e) => e.type === "pr.linked"), c, 60_000);
  await wait("the ticket is seen once by the reconciler", () => eventsOf(r, TASK_ID).some((e) => e.type === "ticket.seen"), c, 30_000);
  await stopAndExpect(c);
  return r;
}
async function runUntil(r: Rig, what: string, cond: () => boolean): Promise<void> {
  const c = start(r);
  try {
    await wait(what, cond, c, 60_000);
    await stopAndExpect(c);
  } catch (e) {
    throw new Error(`${String(e)}; net: ${lines(r, "net.log").filter((l) => /pulls|PATCH|comments/.test(l)).slice(-6).join(" | ")}`);
  } finally { c.proc.kill("SIGKILL"); }
}

test("a ticket edited while its PR is open: v1 is CANCELLED, its PR is closed with a comment that names v2, v2 exists", async () => {
  const r = await withOpenPr();
  try {
    asPerson(r, (s) => { Object.assign(issueOf(s), { body: `${issueOf(s).body}\n- Given a new rule, When it is used, Then it holds.`, editedAt: "2026-12-02T10:00:00Z", editor: "maint" }); });
    await runUntil(r, "v1 cancelled and v2 made", () => task(r, TASK_ID)?.status === "CANCELLED" && task(r, `${TASK_ID}@v2`) !== undefined && pullOf(net(r)).state === "closed");
    assert.equal(task(r, TASK_ID)?.status, "CANCELLED");
    assert.equal(pullOf(net(r)).state, "closed", "the PR of v1 is closed");
    assert.ok((pullOf(net(r)).comments ?? []).some((c) => /v2/.test(c.body)), "the comment on the closed PR names v2");
  } finally { await r.cleanup(); }
});

test("a ticket closed by a person while its task is BLOCKED with an open PR: CANCELLED and the PR is closed", async () => {
  const r = await withOpenPr();
  try {
    asPerson(r, (s) => { pullOf(s).sha = OTHER; }); // somebody pushed to the branch: the engine blocks the task
    await runUntil(r, "BLOCKED with the PR still open", () => task(r, TASK_ID)?.status === "BLOCKED");
    assert.equal(pullOf(net(r)).state ?? "open", "open");
    asPerson(r, (s) => { Object.assign(issueOf(s), { state: "closed", closedAt: "2026-12-02T11:00:00Z", closedBy: "maint", stateReason: "not_planned" }); });
    await runUntil(r, "CANCELLED and the PR closed", () => task(r, TASK_ID)?.status === "CANCELLED" && pullOf(net(r)).state === "closed");
    assert.equal(task(r, TASK_ID)?.status, "CANCELLED");
  } finally { await r.cleanup(); }
});

test("a ticket edited after the merge: one comment, one signal, the task stays merged, nothing is cancelled", async () => {
  const r = await withOpenPr();
  try {
    asPerson(r, (s) => { Object.assign(pullOf(s), { state: "closed", mergedAt: "2026-12-02T09:00:00Z", mergeSha: MERGE }); });
    await runUntil(r, "MERGED", () => ["MERGED", "LEARNING", "DONE"].includes(task(r, TASK_ID)?.status ?? ""));
    const merged = task(r, TASK_ID)?.status;
    asPerson(r, (s) => { Object.assign(issueOf(s), { body: `${issueOf(s).body}\n- late change`, editedAt: "2026-12-02T12:00:00Z", editor: "maint" }); });
    await runUntil(r, "the comment about the late edit", () => issueOf(net(r)).comments.some((c) => /merged/i.test(c.body) && !/kiln:pr/.test(c.body)));
    const seen = lines(r, "net.log").filter((l) => /^GET \S+\/issues\/1$/.test(l)).length;
    await runUntil(r, "three more ticks of the reconciler", () => lines(r, "net.log").filter((l) => /^GET \S+\/issues\/1$/.test(l)).length >= seen + 3);
    assert.equal(task(r, TASK_ID)?.status, merged, "no transition");
    assert.equal(task(r, `${TASK_ID}@v2`), undefined, "no new version");
    assert.equal(issueOf(net(r)).comments.filter((c) => /merged/i.test(c.body) && !/kiln:pr/.test(c.body)).length, 1, "one comment, not one per tick");
  } finally { await r.cleanup(); }
});

test("a prerequisite that is reverted: its running dependent is BLOCKED and told, the dependent nobody claimed is told with deps-unsatisfiable, nothing else changes", async () => {
  const r = await accepted(PROJECT.replace("kiln: 1", "kiln: 1\nlimits: { max_concurrency: 1 }"));
  try {
    const c0 = start(r);
    await wait("the PR is open and linked", () => (net(r).pulls ?? []).length === 1 && eventsOf(r, TASK_ID).some((e) => e.type === "pr.linked"), c0, 60_000);
    await wait("the ticket is seen once", () => eventsOf(r, TASK_ID).some((e) => e.type === "ticket.seen"), c0, 30_000);
    await stopAndExpect(c0);
    // A new task reads the project file at the base: the base of this project carries it (the fixture of the loop's kit has none).
    const git = (...a: string[]) => execFileSync("git", ["-C", r.project, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
    git("add", ".kiln/project.yaml");
    git("commit", "-q", "-m", "chore: the project file");
    const mergeSha = execFileSync("git", ["-C", r.project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    asPerson(r, (s) => {
      Object.assign(pullOf(s), { state: "closed", mergedAt: "2026-12-02T09:00:00Z", mergeSha });
      for (const n of [2, 3]) { const t = ticket(n, `Dependent ${n}`); t.body = `${t.body}\n\nDepends on: #1`; s.issues.push(t); }
    });
    r.scenario.hold = true; // the agent of the claimed dependent keeps running
    const c = start(r);
    try {
      await wait("the first dependent runs, the second waits for the free worker", () => task(r, "proj#2")?.status === "RUNNING" && task(r, "proj#3")?.status === "QUEUED", c, 60_000);
      git("commit", "-q", "--allow-empty", "-m", `Revert the change\n\nThis reverts commit ${mergeSha}.`);
      await wait("proj#1 is REVERTED, the dependents are told", () => task(r, TASK_ID)?.status === "REVERTED" && task(r, "proj#2")?.status === "BLOCKED"
        && [2, 3].every((n) => issueOf(net(r), n).comments.some((x) => /depends on/i.test(x.body))), c, 60_000);
      assert.equal(task(r, "proj#3")?.status, "QUEUED", "the dependent nobody claimed stays where it is");
      assert.ok(!eventsOf(r, "proj#3").some((e) => e.type === "task.claimed"), "and was never claimed");
      assert.ok(eventsOf(r, "proj#2").some((e) => e.type === "task.transition" && (e.payload as { to?: string }).to === "BLOCKED"), "the running dependent was moved to BLOCKED by a recorded transition");
      await stopAndExpect(c);
    } finally { c.proc.kill("SIGKILL"); }
  } finally { await r.cleanup(); }
});

test("kiln pause --project stops a running engine from claiming the next ticket, kiln resume lets it go on; the task already claimed is not touched", async () => {
  const r = await rig([1], { hold: true });
  const say = async (cmd: "pause" | "resume"): Promise<number> => await runCli([cmd, "--project", "site", "--home", r.home], { stdout: () => undefined, stderr: () => undefined }, { env: {}, cwd: r.project, clock: () => new Date() });
  const spawns = () => lines(r, "agent.log").filter((l) => l.startsWith("spawn"));
  const c = start(r);
  try {
    await wait("ticket 1 runs", () => spawns().length === 1, c);
    assert.equal(await say("pause"), 0);
    asPerson(r, (s) => { s.issues.push(ticket(2, "Task number 2")); });
    await new Promise((res) => setTimeout(res, 14_000)); // an engine that was not paused takes a ticket through intake and claims it within this time
    assert.equal(spawns().length, 1, "the paused project claimed nothing new");
    assert.equal(status(r, "site#2"), "INTAKE", "the new ticket gets no further than its row");
    assert.equal(status(r, "site#1"), "RUNNING", "the claimed task is not touched");
    assert.equal(await say("resume"), 0);
    await wait("ticket 2 is claimed after the resume", () => spawns().length === 2, c);
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a person closes the PR without merging: the task is CANCELLED", async () => {
  const r = await withOpenPr();
  try {
    asPerson(r, (s) => { pullOf(s).state = "closed"; });
    await runUntil(r, "CANCELLED", () => task(r, TASK_ID)?.status === "CANCELLED");
    assert.equal(task(r, `${TASK_ID}@v2`), undefined, "a closed PR is not an edit: no new version");
  } finally { await r.cleanup(); }
});

test("a write to a PR that GitHub does not take is a finding a person sees in kiln status, not a lost one", async () => {
  const r = await withOpenPr();
  try {
    writeFileSync(join(r.net, "refuse-pr-comments"), "1");
    asPerson(r, (s) => { Object.assign(issueOf(s), { body: `${issueOf(s).body}\n- another rule`, editedAt: "2026-12-02T10:00:00Z", editor: "maint" }); });
    const out: string[] = [];
    await runUntil(r, "the finding is recorded", () => {
      const st = reader(r);
      try { return listEngineEvents(st, "proj", 50).events.some((e) => e.kind.startsWith("finding.pr-github-")); } finally { st.close(); }
    });
    assert.equal(await runCli(["status", "--home", r.home], { stdout: (x) => out.push(x), stderr: () => undefined }, { env: {}, cwd: r.project, clock: () => new Date() }), 0);
    assert.match(out.join(""), /finding\.pr-github-/);
  } finally { await r.cleanup(); }
});

test("three tasks in a row that fail with the same class open the breaker: the next ticket is not dispatched, the notice names the tasks, and a person's reset lets it go on", async () => {
  const r = await rig([1, 2, 3], { blockInfra: true });
  const ask = async (...a: string[]): Promise<{ code: number; out: string }> => {
    const out: string[] = [];
    const code = await runCli([...a, "--home", r.home], { stdout: (x) => out.push(x), stderr: (x) => out.push(x) }, { env: {}, cwd: r.project, clock: () => new Date() });
    return { code, out: out.join("") };
  };
  const c = start(r);
  try {
    await wait("three tasks are BLOCKED", () => ["site#1", "site#2", "site#3"].every((id) => status(r, id) === "BLOCKED"), c, 60_000);
    asPerson(r, (st) => { for (const n of [4, 5]) st.issues.push(ticket(n, `Task number ${n}`)); });
    await wait("the engine says why it stops", () => c.err.join("").includes("breaker-open"), c, 30_000).catch((e: unknown) => { throw new Error(`${String(e)} STATUS ${[1, 2, 3, 4, 5].map((n) => status(r, `site#${n}`)).join(",")} OUT ${c.out.join("").slice(-300)}`); });
    await new Promise((res) => setTimeout(res, 4000));
    for (const id of ["site#4", "site#5"]) assert.equal(["RUNNING", "PREPARING", "BLOCKED"].includes(status(r, id) ?? ""), false, `${id} was not dispatched: ${status(r, id)}`);
    assert.match((await ask("breaker", "--project", "site")).out, /open|stopped/i);
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); }
  try {
    assert.equal((await ask("breaker", "reset", "--project", "site")).code, 0);
    r.scenario.blockInfra = false;
    const c2 = start(r);
    try {
      await wait("the next tickets are dispatched after the reset", () => ["site#4", "site#5"].every((id) => status(r, id) === "PR_OPEN"), c2, 60_000);
      await stopAndExpect(c2);
    } finally { c2.proc.kill("SIGKILL"); }
  } finally { await r.cleanup(); }
});

test("the engine dies between the push and the record of it in SQLite: the next start finds the new head on the PR, takes it as its own and does not BLOCK", async () => {
  const r = await withOpenPr();
  const ref = "refs/heads/kiln/proj-1";
  try {
    const s = reader(r);
    try { s.beginPush("proj", ref, OTHER); } finally { s.close(); } // what the engine writes before it pushes: the row of a push that has not been recorded
    asPerson(r, (st) => { pullOf(st).sha = OTHER; }); // the push reached GitHub
    await runUntil(r, "the push is recorded as the engine's own", () => { const st = reader(r); try { return st.getPushState("proj", ref).lastPushedSha === OTHER; } finally { st.close(); } });
    assert.equal(task(r, TASK_ID)?.status, "PR_OPEN", "not BLOCKED");
    assert.ok(!eventsOf(r, TASK_ID).some((e) => e.type === "task.blocked"), "no block record");
  } finally { await r.cleanup(); }
});
