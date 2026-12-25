import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { loadTask } from "../contract/index.ts";
import { dossierPath, writeTaskYamlBeforeClaim } from "../dossier/index.ts";
import { applyTransition, baseContext, decide, taskView } from "../state/index.ts";
import { Store } from "../store/index.ts";
import { ModelCallError, createAnthropicReadiness } from "./anthropic.ts";
import { ASK, CANARY, READY, httpError, rig, scriptedModel, usage } from "./driver-testkit.ts";
import { GOOD_BODY } from "./test-fixtures.ts";

const LIM = { maxAttempts: 3, maxInfra: 5, maxMergeLaps: 5 };
const statusOf = (r: ReturnType<typeof rig>, id = "site#42"): string | undefined => r.store.getTask(id)?.status;
const eventsOf = (r: ReturnType<typeof rig>, type: string, id = "site#42") => r.store.listEvents(id).filter((e) => e.type === type);
const yamlOf = (r: ReturnType<typeof rig>, id = "site#42"): string => readFileSync(join(dossierPath(r.home, "site", id), "task.yaml"), "utf8");
const usd = (r: ReturnType<typeof rig>, id = "site#42"): number => r.store.spendWithin({ project: "site", taskId: id, fallbackUsd: r.deps.limits.run_budget_usd, limit: 100 }).usd;

/** What the reconciler does for an edit before the first claim: the row goes back to INTAKE in the same version. */
function reintake(r: ReturnType<typeof rig>, id = "site#42"): void {
  const t = r.store.getTask(id)!;
  const d = decide(taskView(t), { name: "ticket-edited" }, { ...baseContext(LIM, (x) => x), everClaimed: false });
  assert.equal(d.kind, "transition");
  if (d.kind === "transition") applyTransition(r.store, id, taskView(t), d);
}

test("a ready ticket: one row, one model call, task.yaml that loads back equal, the event and QUEUED", async () => {
  const r = rig();
  r.tracker.add("42");
  r.model.log.length = 0;
  const rep = await r.pass();
  assert.deepEqual(rep.adopted, ["site#42"]);
  assert.equal(r.model.log.length, 1);
  assert.equal(statusOf(r), "QUEUED");
  const task = loadTask(yamlOf(r));
  assert.equal(task.task_id, "site#42");
  assert.deepEqual(parse(yamlOf(r)), JSON.parse(JSON.stringify(task)));
  assert.equal(task.objective, "The RSVP form loses the guest's emoji.");
  const tr = eventsOf(r, "task.transition");
  assert.equal(tr.length, 1);
  assert.deepEqual((tr[0]!.payload as { from: string; to: string; event: string }).event, "readiness-ok");
  assert.equal(eventsOf(r, "ticket.seen").length, 1);
  assert.deepEqual(rep.results.map((x) => x.outcome), ["queued"]);
  assert.equal(r.store.listRuns("site#42").length, 1);
  assert.equal(r.store.listRuns("site#42")[0]!.outcome, "answered");
});

test("a second pass changes nothing and calls nothing; one ticket is one task", async () => {
  const r = rig();
  r.tracker.add("42");
  await r.pass();
  const before = JSON.stringify(r.store.listEvents("site#42"));
  const rep = await r.pass();
  assert.equal(r.model.log.length, 1);
  assert.deepEqual(rep.adopted, []);
  assert.deepEqual(rep.results, []);
  assert.equal(JSON.stringify(r.store.listEvents("site#42")), before);
});

test("needs-clarification posts its comment once and moves to NEEDS_CLARIFICATION", async () => {
  const r = rig({}, {});
  (r.deps as { model: unknown }).model = scriptedModel([ASK("What is the expected name?")]);
  r.tracker.add("42");
  await r.pass();
  assert.equal(statusOf(r), "NEEDS_CLARIFICATION");
  assert.equal(r.tracker.comments.length, 1);
  assert.match(r.tracker.comments[0]!, /expected name/);
  assert.equal(r.tracker.count("transition:42:needs-clarification"), 1);
  await r.pass();
  assert.equal(r.tracker.comments.length, 1);
  assert.equal((r.deps.model as ReturnType<typeof scriptedModel>).log.length, 1);
});

test("crash after the paid answer (comment fails): the next pass replays it, no second call, the same comment text", async () => {
  const model = scriptedModel([ASK("First question?"), ASK("Different question?")]);
  const r = rig({ model });
  r.tracker.add("42");
  r.tracker.failOnce.add("commentOnce:42");
  const a = await r.pass();
  assert.equal(a.results[0]!.outcome, "failed");
  assert.equal(statusOf(r), "INTAKE");
  assert.equal(eventsOf(r, "intake.answer").length, 1);
  r.clock.advance(61_000);
  const b = await r.pass();
  assert.equal(b.results[0]!.outcome, "needs-clarification");
  assert.equal(b.replayed, 1);
  assert.equal(model.log.length, 1, "exact log: one paid call over both passes");
  assert.equal(r.tracker.comments.length, 1);
  assert.match(r.tracker.comments[0]!, /First question/);
});

test("crash after the comment before the state: the comment is not posted again", async () => {
  const model = scriptedModel([ASK("Q one?")]);
  const r = rig({ model });
  r.tracker.add("42");
  r.tracker.failOnce.add("transition:42:needs-clarification");
  await r.pass();
  assert.equal(statusOf(r), "INTAKE");
  assert.equal(r.tracker.comments.length, 1);
  r.clock.advance(61_000);
  await r.pass();
  assert.equal(statusOf(r), "NEEDS_CLARIFICATION");
  assert.equal(r.tracker.comments.length, 1);
  assert.equal(model.log.length, 1);
});

test("crash after task.yaml was written, before the commit: no half task, the next pass finishes it with no new call", async () => {
  const r = rig();
  r.tracker.add("42");
  // The commit fails after task.yaml was written: a trigger refuses the move to QUEUED, as a crash at that point would.
  r.store.transaction((db) => db.exec("CREATE TRIGGER boom BEFORE UPDATE ON tasks WHEN NEW.status = 'QUEUED' BEGIN SELECT RAISE(ABORT, 'crash'); END"));
  const a = await r.pass();
  assert.equal(a.results[0]!.outcome, "failed");
  assert.equal(statusOf(r), "INTAKE", "the state did not move");
  assert.equal(eventsOf(r, "task.transition").length, 0);
  assert.equal(loadTask(yamlOf(r)).task_id, "site#42", "the file is there, the row is not queued: the next pass writes the same text");
  r.store.transaction((db) => db.exec("DROP TRIGGER boom"));
  r.clock.advance(61_000);
  const b = await r.pass();
  assert.equal(b.results[0]!.outcome, "queued");
  assert.equal(r.model.log.length, 1);
  assert.equal(loadTask(yamlOf(r)).task_id, "site#42");
});

test("an edited ticket goes through the gate again in the same version; new text pays, the same text does not", async () => {
  const model = scriptedModel([ASK("Q?"), READY]);
  const r = rig({ model });
  r.tracker.add("42");
  await r.pass();
  assert.equal(statusOf(r), "NEEDS_CLARIFICATION");
  // Only a label changes: the content is the same, the stored answer is used.
  r.tracker.tickets.set("42", { ...r.tracker.tickets.get("42")!, labels: ["kiln:ready", "extra"] });
  reintake(r);
  await r.pass();
  assert.equal(model.log.length, 1, "same text is not paid for twice");
  assert.equal(statusOf(r), "NEEDS_CLARIFICATION");
  // The text changes: a new call, and the answer is now ready.
  r.tracker.tickets.set("42", { ...r.tracker.tickets.get("42")!, body: `${GOOD_BODY}\n- Given more When x Then y.` });
  reintake(r);
  await r.pass();
  assert.equal(model.log.length, 2);
  assert.equal(statusOf(r), "QUEUED");
  assert.equal(loadTask(yamlOf(r)).acceptance_criteria.length, 3);
  assert.equal(r.store.getTask("site#42")!.version, 1);
  // QUEUED edited again before a claim: task.yaml is replaced by the new text.
  r.tracker.tickets.set("42", { ...r.tracker.tickets.get("42")!, body: `${GOOD_BODY}\n- Given more When x Then y.\n- Given z When a Then b.` });
  reintake(r);
  const last = await r.pass();
  assert.deepEqual(last.results.map((x) => x.outcome), ["queued"], JSON.stringify(last));
  assert.equal(loadTask(yamlOf(r)).acceptance_criteria.length, 4);
});

test("an untrusted ticket never reaches the model; the comment says why", async () => {
  const r = rig();
  r.tracker.add("42", {}, "stranger");
  await r.pass();
  assert.equal(r.model.log.length, 0);
  assert.equal(r.store.listRuns("site#42").length, 0);
  assert.equal(statusOf(r), "NEEDS_CLARIFICATION");
  assert.match(r.tracker.comments[0]!, /write access/);
  assert.equal(existsSync(join(dossierPath(r.home, "site", "site#42"), "task.yaml")), false);
});

test("a ticket that changes while it is read is not judged and nothing is stored", async () => {
  const r = rig();
  r.tracker.add("42");
  let n = 0;
  r.tracker.hook = (m) => { if (m.startsWith("provenance")) { n += 1; r.tracker.author.set("42", n % 2 === 0 ? "stranger" : "maint"); } };
  const rep = await r.pass();
  assert.equal(r.model.log.length, 0);
  assert.deepEqual(rep.results, [{ taskId: "site#42", outcome: "skipped", reason: "unsettled" }]);
  assert.equal(statusOf(r), "INTAKE");
  assert.equal(r.tracker.comments.length, 0);
});

test("one bad ticket does not stop the others; its failure is counted, bounded, and reaches a person", async () => {
  const r = rig();
  r.tracker.add("1", { title: "A one" });
  r.tracker.add("2");
  r.tracker.failOnce.add("get:1");
  const rep = await r.pass();
  const byId = Object.fromEntries(rep.results.map((x) => [x.taskId, x]));
  assert.equal(byId["site#2"]!.outcome, "queued");
  assert.deepEqual(byId["site#1"], { taskId: "site#1", outcome: "failed", kind: "tracker", count: 1 });
  assert.equal(r.store.getTask("site#1")!.infra, 0, "the task's infra counter is not touched");
  // Inside the pause nothing is tried.
  r.clock.advance(30_000);
  assert.deepEqual((await r.pass()).results, [{ taskId: "site#1", outcome: "skipped", reason: "backoff" }]);
  // Two more failures: the third tells a person, once.
  for (const wait of [61_000, 121_000]) { r.clock.advance(wait); r.tracker.failOnce.add("get:1"); await r.pass(); }
  assert.equal(r.signals.length, 1);
  assert.equal(r.signals[0]!.kind, "intake-failing");
  assert.match(r.signals[0]!.detail, /Editing the ticket/);
  // The pause is capped, and the ticket is retried for ever (no dead end).
  r.clock.advance(3_600_001);
  assert.equal((await r.pass()).results[0]!.outcome, "queued");
});

test("a failing ticket does not starve the others when the pass is small", async () => {
  const r = rig({ maxTickets: 1 });
  r.tracker.add("1");
  r.tracker.add("2");
  r.tracker.failOnce.add("get:1");
  await r.pass();
  r.clock.advance(61_000);
  const rep = await r.pass();
  assert.equal(rep.results[0]!.taskId, "site#2", "least recently tried goes first");
  assert.equal(rep.truncated, true);
});

test("a model failure is infrastructure: no ticket state, the reservation counts, no retry inside the pause", async () => {
  const model = scriptedModel([httpError(529)]);
  const r = rig({ model });
  r.tracker.add("42");
  const rep = await r.pass();
  assert.deepEqual(rep.results[0], { taskId: "site#42", outcome: "failed", kind: "model", count: 1, cause: "http 529" });
  assert.equal(statusOf(r), "INTAKE");
  assert.equal(r.tracker.comments.length, 0);
  assert.equal(usd(r), r.store.reservedUsd(r.store.listRuns("site#42")[0]!.id));
  assert.equal(r.store.listRuns("site#42")[0]!.outcome, "error-http");
  await r.pass();
  assert.equal(model.log.length, 1);
});

test("a malformed answer is a failure, never ready; its known cost is counted", async () => {
  const model = scriptedModel([usage("not json", 2000, 10)]);
  const r = rig({ model });
  r.tracker.add("42");
  const rep = await r.pass();
  assert.deepEqual(rep.results[0], { taskId: "site#42", outcome: "failed", kind: "bad-answer", count: 1, cause: "bad-answer" });
  assert.equal(statusOf(r), "INTAKE");
  assert.equal(eventsOf(r, "intake.answer").length, 0, "an invalid answer is never stored");
  assert.ok(Math.abs(usd(r) - (2000 * 15 + 10 * 75) / 1e6) < 1e-9);
});

test("cost: a known usage is counted at the fixed prices, an unknown one counts as the whole reservation", async () => {
  const known = rig({ model: scriptedModel([usage(READY, 1000, 100)]) });
  known.tracker.add("42");
  await known.pass();
  assert.ok(Math.abs(usd(known) - (1000 * 15 + 100 * 75) / 1e6) < 1e-9);
  const unknown = rig({ model: scriptedModel([READY]) });
  unknown.tracker.add("42");
  await unknown.pass();
  assert.equal(usd(unknown), 3, "the whole reservation: run_budget_usd");
});

test("no budget: no call, no run row, the ticket waits; the call limit of the pass is also a wait", async () => {
  const out = rig({}, { daily_budget_usd: 0 });
  out.tracker.add("42");
  const rep = await out.pass();
  assert.equal(rep.results[0]!.outcome, "waiting");
  assert.equal(out.model.log.length, 0);
  assert.equal(out.store.listRuns("site#42").length, 0, "no run was reserved");
  assert.equal(statusOf(out), "INTAKE");
  const small = rig({}, { run_budget_usd: 0.01 });
  small.tracker.add("42");
  const w = (await small.pass()).results[0]!;
  assert.equal(w.outcome, "waiting");
  assert.equal(small.model.log.length, 0);
  assert.equal(small.store.listRuns("site#42").length, 0);
  const capped = rig({ maxPaidCalls: 1 });
  for (const n of ["1", "2", "3"]) capped.tracker.add(n);
  const c = await capped.pass();
  assert.equal(c.paidCalls, 1);
  assert.equal(capped.model.log.length, 1);
  assert.deepEqual(c.results.map((x) => x.outcome).sort(), ["queued", "waiting", "waiting"]);
});

test("a kill switch stops the call too", async () => {
  const r = rig({ activeSwitch: () => ({ name: "pause", source: "file", at: "2026-12-01T00:00:00Z", by: "x" }) });
  r.tracker.add("42");
  assert.equal((await r.pass()).results[0]!.outcome, "waiting");
  assert.equal(r.model.log.length, 0);
});

test("a pass is bounded in tickets, and says so when it stops short", async () => {
  const r = rig({ maxTickets: 2 });
  for (const n of ["1", "2", "3", "4", "5"]) r.tracker.add(n);
  const rep = await r.pass();
  assert.equal(rep.adopted.length, 2);
  assert.equal(rep.truncated, true);
  assert.equal(rep.results.length, 2);
  assert.equal(r.store.getTask("site#3"), undefined);
});

test("a listing that fails is reported, and rows already in INTAKE are still judged", async () => {
  const r = rig();
  r.tracker.add("42");
  r.tracker.failOnce.add("listReady");
  const a = await r.pass();
  assert.equal(a.listError, "Error");
  assert.equal(a.results.length, 0);
  const b = await r.pass();
  assert.equal(b.results[0]!.outcome, "queued");
});

test("the key is in no event, no report, no signal and no error, whatever the server says", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ error: { message: `bad key ${CANARY}` } }), { status: 401 })) as typeof fetch;
  const model = createAnthropicReadiness({ apiKey: CANARY, model: "claude-opus-5-5", fetchImpl });
  const r = rig({ model: { ...model, upperBoundUsd: () => 0.5 } });
  r.tracker.add("42");
  const rep = await r.pass();
  const seen = JSON.stringify([rep, r.signals, r.store.listEvents("site#42"), r.store.listRuns("site#42"), r.tracker.log, r.tracker.comments]);
  assert.ok(!seen.includes(CANARY));
  assert.equal(rep.results[0]!.outcome, "failed");
});

test("a task that left INTAKE is not read again", async () => {
  const r = rig();
  r.tracker.add("7");
  await r.pass();
  assert.equal(statusOf(r, "site#7"), "QUEUED");
  r.tracker.log.length = 0;
  const rep = await r.pass();
  assert.equal(rep.results.length, 0);
  assert.equal(r.model.log.length, 1);
  assert.equal(r.tracker.count("get:"), 0);
});

test("a ticket that was closed while its row waits in INTAKE is skipped: no call, no comment, no state", async () => {
  const model = scriptedModel([httpError(529)]);
  const r = rig({ model });
  r.tracker.add("42");
  await r.pass();
  assert.equal(model.log.length, 1);
  r.tracker.tickets.set("42", { ...r.tracker.tickets.get("42")!, open: false });
  r.clock.advance(61_000);
  const rep = await r.pass();
  assert.deepEqual(rep.results, [{ taskId: "site#42", outcome: "skipped", reason: "closed" }]);
  assert.equal(model.log.length, 1, "exact log: no second call");
  assert.equal(r.tracker.comments.length, 0);
  assert.equal(statusOf(r), "INTAKE");
});

test("the lock is lost during the call: the answer is kept, there is no comment and no second call", async () => {
  const model = scriptedModel([ASK("Which one?")]);
  const r = rig({ model }, {}, undefined, undefined, 30);
  r.tracker.add("42");
  const thief = Store.open(r.db.path, { clock: r.clock.now });
  let stolen: ReturnType<Store["acquireTaskLock"]> | undefined;
  model.onCall = async () => {
    r.clock.advance(1_000);
    stolen = thief.acquireTaskLock("site#42");
    await new Promise((res) => setTimeout(res, 150));
  };
  const rep = await r.pass();
  assert.deepEqual(rep.results, [{ taskId: "site#42", outcome: "skipped", reason: "lock-lost" }]);
  assert.equal(r.tracker.comments.length, 0);
  assert.equal(r.tracker.count("transition:"), 0);
  assert.equal(statusOf(r), "INTAKE");
  assert.equal(eventsOf(r, "intake.answer").length, 1, "the paid answer is kept");
  thief.releaseTaskLock(stolen!);
  model.onCall = undefined;
  const again = await r.pass();
  assert.equal(again.results[0]!.outcome, "needs-clarification");
  assert.equal(model.log.length, 1, "exact log: one call in all");
  assert.equal(r.tracker.comments.length, 1);
  thief.close();
});

test("the lock is lost while the ticket is read: nothing is reserved and no call is made", async () => {
  const r = rig({}, {}, undefined, undefined, 30);
  r.tracker.add("42");
  r.tracker.delays.set("get", 150);
  const thief = Store.open(r.db.path, { clock: r.clock.now });
  let stolen: ReturnType<Store["acquireTaskLock"]> | undefined;
  r.tracker.hook = (m) => { if (m === "get:42") { r.clock.advance(1_000); stolen = thief.acquireTaskLock("site#42"); } };
  const rep = await r.pass();
  assert.deepEqual(rep.results, [{ taskId: "site#42", outcome: "skipped", reason: "lock-lost" }]);
  assert.equal(r.model.log.length, 0);
  assert.equal(r.store.listRuns("site#42").length, 0);
  thief.releaseTaskLock(stolen!);
  thief.close();
});

for (const slow of ["commentOnce", "transition"] as const) {
  test(`the lock is lost while the tracker works (${slow}): the next step is not taken`, async () => {
    const r = rig({ model: scriptedModel([ASK("Which one?")]) }, {}, undefined, undefined, 30);
    r.tracker.add("42");
    r.tracker.delays.set(slow, 150);
    const thief = Store.open(r.db.path, { clock: r.clock.now });
    let stolen: ReturnType<Store["acquireTaskLock"]> | undefined;
    r.tracker.hook = (m) => { if (m.startsWith(`${slow}:`)) { r.clock.advance(1_000); stolen = thief.acquireTaskLock("site#42"); } };
    const rep = await r.pass();
    assert.deepEqual(rep.results, [{ taskId: "site#42", outcome: "skipped", reason: "lock-lost" }]);
    assert.equal(statusOf(r), "INTAKE", "no state was written");
    assert.equal(r.tracker.count("transition:"), slow === "commentOnce" ? 0 : 1);
    thief.releaseTaskLock(stolen!);
    thief.close();
  });
}

test("task.yaml is replaced only with the proof of an unclaimed INTAKE task of the same id", async () => {
  const r = rig();
  r.tracker.add("42");
  await r.pass();
  const text = yamlOf(r);
  const other = text.replace("RSVP form loses emoji", "Another title");
  const proof = { taskId: "site#42", state: "INTAKE", everClaimed: false } as const;
  for (const bad of [{ ...proof, everClaimed: true }, { ...proof, state: "QUEUED" }, { ...proof, taskId: "site#43" }]) {
    assert.throws(() => writeTaskYamlBeforeClaim(r.home, "site", other, bad as never), /may be replaced only/);
  }
  assert.equal(yamlOf(r), text, "nothing changed");
  writeTaskYamlBeforeClaim(r.home, "site", other, proof);
  assert.equal(yamlOf(r), other);
  writeTaskYamlBeforeClaim(r.home, "site", other, proof);
});

test("rows already in INTAKE are also bounded by the pass size", async () => {
  const r = rig({ model: scriptedModel([httpError(500)]) });
  for (const n of ["1", "2", "3", "4", "5"]) r.tracker.add(n);
  assert.equal((await r.pass()).results.length, 5);
  r.clock.advance(61_000);
  r.deps.maxTickets = 2;
  const rep = await r.pass();
  assert.equal(rep.results.length, 2);
  assert.equal(rep.truncated, true);
});

test("failures are told apart in the report: max_tokens, refusal, 429, 500, 529", async () => {
  const causes: [ModelCallError, string][] = [
    [new ModelCallError("truncated"), "truncated"], [new ModelCallError("refused"), "refused"],
    [httpError(429), "http 429"], [httpError(500), "http 500"], [httpError(529), "http 529"],
  ];
  for (const [err, cause] of causes) {
    const r = rig({ model: scriptedModel([err]) });
    r.tracker.add("42");
    const out = (await r.pass()).results[0]!;
    assert.equal(out.outcome, "failed");
    assert.equal((out as { cause?: string }).cause, cause);
    assert.equal(statusOf(r), "INTAKE");
  }
});

test("a ticket that fails at every pass is bounded: after 3 paid failures it waits for a person, with an event and a signal", async () => {
  const model = scriptedModel([new ModelCallError("truncated")]);
  const r = rig({ model });
  r.tracker.add("42");
  for (const wait of [0, 61_000, 121_000]) { r.clock.advance(wait); assert.equal((await r.pass()).results[0]!.outcome, "failed"); }
  assert.equal(model.log.length, 3);
  assert.equal(eventsOf(r, "intake.parked").length, 1);
  assert.deepEqual(r.signals.filter((s) => s.kind === "intake-parked").map((s) => s.taskId), ["site#42"]);
  // Pause passed, still no call: it waits for a person.
  r.clock.advance(3_600_001);
  const w = (await r.pass()).results[0]!;
  assert.equal(w.outcome, "waiting");
  assert.match((w as { reason: string }).reason, /edit the ticket/);
  assert.equal(model.log.length, 3, "exact log: no fourth call");
  // An edit is the way out: the text changes, the count starts again.
  r.tracker.tickets.set("42", { ...r.tracker.tickets.get("42")!, body: `${GOOD_BODY}\n- Given more When x Then y.` });
  assert.equal((await r.pass()).results[0]!.outcome, "failed");
  assert.equal(model.log.length, 4);
  // A day after the last failure it is tried once more, even without an edit.
  r.clock.advance(24 * 3_600_000 + 1);
  const again = rig({ model: scriptedModel([new ModelCallError("truncated")]) });
  again.tracker.add("42");
  for (const wait of [0, 61_000, 121_000]) { again.clock.advance(wait); await again.pass(); }
  again.clock.advance(24 * 3_600_000 + 1);
  assert.equal((await again.pass()).results[0]!.outcome, "failed");
  assert.equal((again.deps.model as ReturnType<typeof scriptedModel>).log.length, 4);
});

test("a failure after the answer (the comment) is not counted as a failed paid call", async () => {
  const r = rig({ model: scriptedModel([ASK("Q?")]) });
  r.tracker.add("42");
  for (const wait of [0, 61_000, 121_000]) { r.tracker.failOnce.add("commentOnce:42"); r.clock.advance(wait); await r.pass(); }
  assert.equal(eventsOf(r, "intake.parked").length, 0);
  r.clock.advance(3_600_000);
  assert.equal((await r.pass()).results[0]!.outcome, "needs-clarification");
});

test("the budget changes between the question and the reservation: no call, and the run costs nothing", async () => {
  const shrink = rig({}, {});
  shrink.store.createTask({ id: "site#99", project: "site", maxRuns: 5 });
  let n = 0;
  shrink.deps.activeSwitch = () => {
    n += 1;
    // The first question has read the spend by now; before the reservation asks again another process spends the day's money.
    if (n === 1) shrink.store.appendEvent({ taskId: "site#99", type: "run.cost", payload: { usd: 99.9 } });
    return undefined;
  };
  shrink.tracker.add("42");
  const out = (await shrink.pass()).results[0]!;
  assert.equal(out.outcome, "waiting");
  assert.equal(shrink.model.log.length, 0);
  const runs = shrink.store.listRuns("site#42");
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.outcome, "not-called");
  assert.equal(usd(shrink), 0, "the run is counted at its cost: nothing was sent");
  // A pause flag that appears in between also stops it, with no run at all.
  const paused = rig({});
  let k = 0;
  paused.deps.activeSwitch = () => (++k >= 2 ? { name: "pause", source: "file", at: "2026-12-01T00:00:00Z", by: "x" } : undefined);
  paused.tracker.add("42");
  assert.equal((await paused.pass()).results[0]!.outcome, "waiting");
  assert.equal(paused.model.log.length, 0);
  assert.equal(paused.store.listRuns("site#42").length, 0);
});
