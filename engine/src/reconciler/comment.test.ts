import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { listNotices, readCommentIntent, recordCommentIntent } from "../store/index.ts";
import { markerOf } from "./ids.ts";
import { humanNotifier } from "./notify.ts";
import { ENGINE_LOGIN, FakeIssues } from "./ports-testkit.ts";
import { PROJECT, rig } from "./testkit.ts";
import { githubTicketsPort } from "./tickets-port.ts";
import type { TicketsPort } from "./types.ts";

const child = join(dirname(fileURLToPath(import.meta.url)), "ports-child-comment.ts");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const mine = (gh: FakeIssues) => gh.comments.filter((c) => c.user === ENGINE_LOGIN);

async function world(skewMs = 0) {
  const gh = await new FakeIssues().start();
  const r = rig();
  // GitHub's clock is the engine's plus the skew: the engine's clock is never the right one to search by.
  gh.time = () => r.clock.now().getTime() + skewMs;
  const n = humanNotifier({ store: r.store, project: PROJECT, redact: (t) => t });
  const port = githubTicketsPort({ adapter: gh.adapter(), redact: (t) => t, store: r.store, clock: r.clock.now, project: PROJECT, notice: n.notice });
  return { gh, r, port, n, done: async () => { r.cleanup(); await gh.stop(); } };
}
const marker = (k = "k") => markerOf("note", "proj#1", k);

for (const [name, skew] of [["10 minutes ahead", 10 * MIN], ["10 minutes behind", -10 * MIN], ["1 day ahead", DAY], ["1 day behind", -DAY], ["no skew", 0]] as const) {
  test(`GitHub's clock ${name} of the engine's: the engine's own comment is found again and exactly one is posted`, async () => {
    const w = await world(skew);
    for (let i = 0; i < 40; i++) w.gh.comments.push({ user: "bob", body: `old ${i}`, at: new Date(w.gh.time() - 3 * DAY).toISOString() });
    assert.deepEqual(await w.port.commentOnce("1", marker(), "hello"), { posted: true });
    w.r.clock.advance(7 * MIN);
    assert.deepEqual(await w.port.commentOnce("1", marker(), "hello"), { posted: false });
    assert.equal(mine(w.gh).length, 1);
    assert.equal(readCommentIntent(w.r.store, PROJECT, marker()), new Date(w.r.clock.now().getTime() - 7 * MIN + skew).toISOString(), "the stored time is GitHub's, not the engine's");
    await w.done();
  });
}

test("no usable Date header (missing, or not the one fixed format): no post, one notice, a throw so the duty tries again; with a header it posts once", async () => {
  const w = await world();
  for (const bad of ["none", "yesterday", "Tue, 31 Feb 2026 99:00:00 GMT"]) {
    w.gh.dateHeader = bad;
    await assert.rejects(w.port.commentOnce("1", marker(), "hello"));
  }
  assert.equal(w.gh.posts().length, 0);
  assert.equal(readCommentIntent(w.r.store, PROJECT, marker()), undefined, "nothing was stored from the engine's clock");
  const notes = listNotices(w.r.store, PROJECT).notices.filter((x) => x.kind === "comment-no-server-time");
  assert.deepEqual(notes.map((x) => x.count), [3], "one notice");
  w.gh.dateHeader = undefined;
  assert.deepEqual(await w.port.commentOnce("1", marker(), "hello"), { posted: true });
  assert.equal(mine(w.gh).length, 1);
  await w.done();
});

/** A tickets port whose adapter dies at a chosen moment, as a killed process does. */
function dying(w: Awaited<ReturnType<typeof world>>, when: "before-post" | "after-post"): { port: TicketsPort; arm: () => void } {
  let armed = false;
  const real = w.gh.adapter();
  const adapter = Object.assign(Object.create(real) as typeof real, { commentOnce: async (...a: Parameters<typeof real.commentOnce>) => {
    if (armed && when === "before-post") { armed = false; throw new Error("killed before the POST"); }
    const r = await real.commentOnce(...a);
    if (armed && when === "after-post") { armed = false; throw new Error("killed after the POST"); }
    return r;
  } });
  return { port: githubTicketsPort({ adapter, redact: (t) => t, store: w.r.store, clock: w.r.clock.now, project: PROJECT, notice: w.n.notice }), arm: () => { armed = true; } };
}

test("a kill between the intent and the POST, between the POST and the record, and between the record and the next tick: always exactly one comment", async () => {
  for (const when of ["before-post", "after-post"] as const) {
    const w = await world(10 * MIN);
    const d = dying(w, when);
    d.arm();
    await assert.rejects(d.port.commentOnce("1", marker(), "hello"), /killed/);
    assert.ok(readCommentIntent(w.r.store, PROJECT, marker()) !== undefined, `${when}: the intent is stored before anything is posted`);
    assert.equal(mine(w.gh).length, when === "before-post" ? 0 : 1, when);
    w.r.clock.advance(3 * MIN);
    assert.deepEqual(await d.port.commentOnce("1", marker(), "hello"), { posted: when === "before-post" }, when);
    assert.deepEqual(await d.port.commentOnce("1", marker(), "hello"), { posted: false }, `${when}: the next tick`);
    assert.equal(mine(w.gh).length, 1, when);
    await w.done();
  }
});

test("a stranger who copies the marker, before and after the intent, never counts: the engine posts once", async () => {
  const w = await world();
  const m = marker();
  w.gh.comments.push({ user: "mallory", body: `${m}\nbefore`, at: new Date(w.gh.time() - DAY).toISOString() });
  assert.deepEqual(await w.port.commentOnce("1", m, "hello"), { posted: true });
  w.gh.comments.push({ user: "mallory", body: `${m}\nafter`, at: new Date(w.gh.time() + MIN).toISOString() });
  assert.deepEqual(await w.port.commentOnce("1", m, "hello"), { posted: false });
  const m2 = marker("other");
  recordIntentThenCopy(w, m2);
  assert.deepEqual(await w.port.commentOnce("1", m2, "hello"), { posted: true });
  assert.equal(mine(w.gh).length, 2, "one for each marker");
  await w.done();
});
function recordIntentThenCopy(w: Awaited<ReturnType<typeof world>>, m: string): void {
  w.gh.comments.push({ user: "mallory", body: m, at: new Date(w.gh.time() + MIN).toISOString() });
}

function run(db: string, base: string, m: string): { go: () => void; out: Promise<{ posted?: boolean; error?: string }> } {
  const p = spawn(process.execPath, [child, db, base, m], { stdio: ["pipe", "pipe", "inherit"], env: {} });
  let buf = "";
  const ready = new Promise<void>((res) => p.stdout.on("data", (d: Buffer) => { buf += d.toString(); if (buf.includes("ready\n")) res(); }));
  const out = new Promise<{ posted?: boolean; error?: string }>((res, rej) => {
    p.on("error", rej);
    p.on("close", () => { const line = buf.split("\n").find((l) => l.startsWith("{")); res(line === undefined ? { error: "no result" } : (JSON.parse(line) as { posted?: boolean })); });
  });
  return { go: () => { void ready.then(() => p.stdin.write("go\n")); }, out };
}

test("two real processes call commentOnce for the same key at once: the lock `comment:<project>:<marker>` in SQLite lets one search and post, the other is refused (LOCK_HELD) or sees the comment; one comment", async () => {
  const gh = await new FakeIssues().start();
  const r = rig();
  gh.listDelayMs = 400;
  gh.time = () => r.clock.now().getTime();
  const m = marker("race");
  const a = run(r.dbPath, gh.base, m);
  const b = run(r.dbPath, gh.base, m);
  a.go();
  b.go();
  const outs = await Promise.all([a.out, b.out]);
  assert.equal(mine(gh).length, 1, JSON.stringify(outs));
  assert.equal(outs.filter((o) => o.posted === true).length, 1);
  assert.ok(outs.every((o) => o.posted !== undefined || o.error === "LOCK_HELD"), JSON.stringify(outs));
  r.cleanup();
  await gh.stop();
});

test("a well-formed Date header years away (2035, 1999) is no usable header: exactly zero posts, one notice, nothing stored; 1 day away still works", async () => {
  const w = await world();
  for (const far of ["Mon, 01 Jan 2035 00:00:00 GMT", "Fri, 01 Jan 1999 00:00:00 GMT"]) {
    w.gh.dateHeader = far;
    for (let i = 0; i < 3; i++) await assert.rejects(w.port.commentOnce("1", marker(), "hello"));
  }
  assert.equal(w.gh.posts().length, 0);
  assert.equal(readCommentIntent(w.r.store, PROJECT, marker()), undefined);
  assert.deepEqual(listNotices(w.r.store, PROJECT).notices.filter((x) => x.kind === "comment-no-server-time").map((x) => x.count), [6], "one notice, counted");
  w.gh.dateHeader = new Date(w.r.clock.now().getTime() + DAY).toUTCString();
  assert.deepEqual(await w.port.commentOnce("1", marker(), "hello"), { posted: true });
  assert.equal(mine(w.gh).length, 1);
  await w.done();
});

test("a stored intent far from the engine's clock (a damaged row) is refused when read: no post, a notice", async () => {
  const w = await world();
  recordCommentIntent(w.r.store, PROJECT, marker("bad"), "2035-01-01T00:00:00.000Z");
  await assert.rejects(w.port.commentOnce("1", marker("bad"), "hello"));
  assert.equal(w.gh.posts().length, 0);
  assert.equal(listNotices(w.r.store, PROJECT).notices.filter((x) => x.kind === "comment-no-server-time").length, 1);
  await w.done();
});
