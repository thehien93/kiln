import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PROJECT, rig, sha } from "./testkit.ts";

const child = join(dirname(fileURLToPath(import.meta.url)), "tick-child.ts");

interface Out { code: number | null; skipped: string[]; applied: string[]; errors: string[] }

function run(path: string): { go: () => void; out: Promise<Out> } {
  const p = spawn(process.execPath, [child, path], { stdio: ["pipe", "pipe", "inherit"], env: {} });
  let buf = "";
  const ready = new Promise<void>((res) => p.stdout.on("data", (d: Buffer) => { buf += d.toString(); if (buf.includes("ready\n")) res(); }));
  const out = new Promise<Out>((res, rej) => {
    p.on("error", rej);
    p.on("close", (code) => {
      const line = buf.split("\n").find((l) => l.startsWith("{"));
      // A child that dies is a result, not an exception: the test then fails on an assertion that names it.
      res(line === undefined ? { code, skipped: [], applied: [], errors: ["the child printed no result"] } : { ...(JSON.parse(line) as Omit<Out, "code">), code });
    });
  });
  return { go: () => { void ready.then(() => p.stdin.write("go\n")); }, out };
}

test("two ticks at the same time on one database from two real processes: one merge event, one transition, no error", async () => {
  const r = rig();
  r.task("proj#1", "AWAIT_HUMAN", { claimed: true, pr: 101 });
  r.store.beginPush(PROJECT, "refs/heads/kiln/proj-1", sha(2));
  r.store.promotePush(PROJECT, "refs/heads/kiln/proj-1");
  const path = r.dbPath;
  const a = run(path);
  const b = run(path);
  a.go();
  b.go();
  const outs = await Promise.all([a.out, b.out]);
  const s = r.store;
  assert.equal(s.listEvents("proj#1").filter((e) => e.type === "task.merged").length, 1);
  assert.equal(s.listEvents("proj#1").filter((e) => e.type === "task.transition" && (e.payload as { event: string }).event === "merged-externally").length, 1);
  assert.equal(s.getTask("proj#1")?.status, "MERGED");
  assert.deepEqual(outs.map((o) => o.code), [0, 0], "both processes ended cleanly");
  assert.deepEqual(outs.flatMap((o) => o.errors), []);
  assert.ok(outs.flatMap((o) => o.skipped).every((x) => x === "locked"));
  r.cleanup();
});
