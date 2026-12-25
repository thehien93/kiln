import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { readBaseCursor } from "../store/index.ts";
import { Repo } from "./ports-testkit.ts";
import { PROJECT, merged, rig } from "./testkit.ts";

const child = join(dirname(fileURLToPath(import.meta.url)), "ports-child.ts");

function run(db: string, repo: string): { go: () => void; out: Promise<{ code: number | null; errors: string[] }> } {
  const p = spawn(process.execPath, [child, db, repo], { stdio: ["pipe", "pipe", "inherit"], env: {} });
  let buf = "";
  const ready = new Promise<void>((res) => p.stdout.on("data", (d: Buffer) => { buf += d.toString(); if (buf.includes("ready\n")) res(); }));
  const out = new Promise<{ code: number | null; errors: string[] }>((res, rej) => {
    p.on("error", rej);
    p.on("close", (code) => {
      const line = buf.split("\n").find((l) => l.startsWith("{"));
      res({ code, errors: line === undefined ? ["the child printed no result"] : (JSON.parse(line) as { errors: string[] }).errors });
    });
  });
  return { go: () => { void ready.then(() => p.stdin.write("go\n")); }, out };
}

test("two real processes tick the same database and the same repository: the revert is applied once, the cursor lands on the tip and nothing errors", async () => {
  const repo = await new Repo().init();
  const a = await repo.commit("a", { f: "1" });
  const r = rig();
  merged(r, "proj#1", "MERGED", a);
  const { gitRevertSource } = await import("./base-source.ts");
  await (await gitRevertSource({ store: r.store, project: PROJECT, gitDir: repo.dir, baseBranch: "main", notify: () => {} }).read()).advance();
  const tip = await repo.commit(`Revert "a"\n\nThis reverts commit ${a}.\n`, { f: "2" });
  const p1 = run(r.dbPath, repo.dir);
  const p2 = run(r.dbPath, repo.dir);
  p1.go();
  p2.go();
  const outs = await Promise.all([p1.out, p2.out]);
  assert.deepEqual(outs.map((o) => o.code), [0, 0]);
  assert.deepEqual(outs.flatMap((o) => o.errors), []);
  assert.equal(r.store.getTask("proj#1")?.status, "REVERTED");
  assert.equal(r.store.listEvents("proj#1").filter((e) => e.type === "task.transition" && (e.payload as { event: string }).event === "revert-detected").length, 1);
  assert.equal(readBaseCursor(r.store, PROJECT), tip);
  r.cleanup();
  await repo.done();
});
