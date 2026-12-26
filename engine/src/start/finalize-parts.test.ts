import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { FakeGithub } from "../pr/test-fixtures.ts";
import { BRANCH, T0, clientOf, closeAll, crashedAfterAccept, events } from "../run/finalize-kit.ts";
import { TASK_ID } from "../run/test-kit.ts";
import { Store, listEngineEvents } from "../store/index.ts";
import type { TrackerAdapter } from "../tracker/types.ts";
import { composeParts } from "./parts.ts";
import type { Externals } from "./parts.ts";
import { makeReporter } from "./report.ts";
import { runRegistry } from "./task-runner.ts";
import { makeKit } from "./testkit.ts";

afterEach(closeAll);

/** The pending Finalize pass of `kiln start`, over the real parts and the real Finalize: a task the loop accepted and nobody finished. */
async function setup(gh: FakeGithub, hooks: { afterCreate?: () => void } = {}) {
  const e = await crashedAfterAccept(gh);
  const store = Store.open(join(e.dir, "kiln.sqlite"), { clock: () => new Date(T0) });
  const comments: { ref: string; marker: string; text: string }[] = [];
  const tracker = { commentOnce: async (ref: string, marker: string, text: string) => { if (!comments.some((c) => c.marker === marker)) comments.push({ ref, marker, text }); return { posted: true }; } } as unknown as TrackerAdapter;
  const x: Externals = { tracker, prs: clientOf(e, gh, hooks), gitDir: e.git.engineGit, fetchBase: async () => undefined, baseSha: async () => e.deps.cfg.baseSha, startup: async () => undefined, readiness: {} as Externals["readiness"], modelName: "m", engineLogin: "kiln-app[bot]", secrets: [] };
  const lines: string[] = [];
  const rep = makeReporter({ store, project: "proj", redact: (t) => t, line: (l) => lines.push(l) });
  const kit = makeKit("proj");
  const parts = composeParts({ project: e.deps.cfg.project, home: e.home, store, pool: kit.pool, control: runRegistry().control, rep, clock: () => new Date(T0), env: {}, remoteUrl: e.deps.cfg.remoteUrl, repo: "", fetch }, x);
  return { e, store, parts, comments, lines, done: () => { store.close(); kit.store.close(); } };
}

test("a task in PR_OPEN without its draft PR: the pass opens one PR, links the ticket once, and a second pass does nothing", async () => {
  const gh = new FakeGithub();
  const s = await setup(gh);
  try {
    await s.parts.finalizePass!();
    assert.equal(gh.prs.length, 1, s.lines.join(" | "));
    assert.equal(events(s.e, "pr.opened").length, 1);
    assert.equal(events(s.e, "pr.linked").length, 1);
    assert.equal(s.comments.length, 1);
    assert.equal(s.comments[0]!.ref, "1");
    assert.match(s.comments[0]!.text, /draft pull request/);
    await s.parts.finalizePass!();
    assert.equal(gh.prs.length, 1, "nothing happens twice");
    assert.equal(s.comments.length, 1);
  } finally { s.done(); }
});

test("the process dies between the POST and the record: the next pass finds that PR and opens no second one", async () => {
  const gh = new FakeGithub();
  let dies = true;
  const s = await setup(gh, { afterCreate: () => { if (dies) { dies = false; throw new TypeError("the engine died here"); } } });
  try {
    await s.parts.finalizePass!();
    assert.equal(gh.prs.length, 1, "the PR exists, the record does not");
    assert.equal(events(s.e, "pr.opened").length, 0);
    assert.ok(listEngineEvents(s.store, "proj", 20).events.some((ev) => ev.kind === "finalize.failed"), "the failure is said, not swallowed");
    await s.parts.finalizePass!();
    assert.equal(gh.prs.length, 1, "one PR");
    assert.equal(events(s.e, "pr.opened").length, 1);
    assert.equal(events(s.e, "pr.linked").length, 1);
    assert.equal(s.comments.length, 1);
    assert.equal(s.store.getTask(TASK_ID)?.status, "PR_OPEN");
  } finally { s.done(); }
});

test("the ticket link is posted under a marker of the task and the PR, so a crash between the comment and its record posts nothing twice", async () => {
  const gh = new FakeGithub();
  const s = await setup(gh);
  try {
    const port = s.parts.finalizeFor!(TASK_ID);
    await port.linkTracker!({ number: 7, url: "https://github.com/acme/site/pull/7" });
    await port.linkTracker!({ number: 7, url: "https://github.com/acme/site/pull/7" });
    assert.equal(s.comments.length, 1);
    assert.match(s.comments[0]!.marker, /^<!-- kiln:[a-z-]{1,20}(?: [A-Za-z0-9._-]{1,64})? -->$/, "the shape the real tracker accepts");
    assert.ok(s.comments[0]!.text.startsWith(s.comments[0]!.marker), "the marker is part of the comment, or the adapter could not find it again");
  } finally { s.done(); }
});
