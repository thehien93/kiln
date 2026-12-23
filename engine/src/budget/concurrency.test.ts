import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openStore } from "./kit.ts";

const worker = fileURLToPath(new URL("./fixtures/worker.ts", import.meta.url));

type Answer = { allowed: boolean; usd?: number; reason?: string };

function start(db: string, task: string, go: string, limits: object): { child: ChildProcess; ready: Promise<void>; answer: Promise<Answer> } {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", worker, db, task, go, JSON.stringify(limits)], { env: {}, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  let onReady: () => void = () => undefined;
  const ready = new Promise<void>((res) => { onReady = res; });
  child.stdout!.on("data", (d: Buffer) => { out += d.toString(); if (out.includes("ready\n")) onReady(); });
  const answer = new Promise<Answer>((res, rej) => {
    child.on("exit", (code) => (code === 0 ? res(JSON.parse(out.split("\n").filter(Boolean).at(-1)!) as Answer) : rej(new Error(`worker exited ${code}: ${out}`))));
  });
  return { child, ready, answer };
}

async function race(tasks: string[], limits: object): Promise<{ answers: Answer[]; spentOrReserved: number }> {
  const { store, dir, path } = openStore();
  for (const t of new Set(tasks)) store.createTask({ id: t, project: "p", maxRuns: 20 });
  store.close();
  const go = join(dir, "go");
  const procs = tasks.map((t) => start(path, t, go, limits));
  await Promise.all(procs.map((p) => p.ready));
  writeFileSync(go, "");
  const answers = await Promise.all(procs.map((p) => p.answer));
  return { answers, spentOrReserved: answers.reduce((s, a) => s + (a.usd ?? 0), 0) };
}

test("AC1: three workers of one task, started together, cannot reserve more than the task budget", async () => {
  const { answers, spentOrReserved } = await race(["p#1", "p#1", "p#1"], { run_budget_usd: 3, task_budget_usd: 5, daily_budget_usd: 100 });
  assert.equal(spentOrReserved, 5, "3 + 2, never 9");
  assert.deepEqual(answers.map((a) => a.allowed).sort(), [false, true, true]);
  assert.deepEqual(answers.filter((a) => !a.allowed).map((a) => a.reason), ["task_budget"]);
});

test("AC1: four workers on four tasks of one project cannot reserve more than the daily budget", async () => {
  const { answers, spentOrReserved } = await race(["p#1", "p#2", "p#3", "p#4"], { run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 });
  assert.equal(spentOrReserved, 5);
  assert.equal(answers.filter((a) => a.allowed).length, 2);
  assert.deepEqual(answers.filter((a) => !a.allowed).map((a) => a.reason), ["daily_budget", "daily_budget"]);
});
