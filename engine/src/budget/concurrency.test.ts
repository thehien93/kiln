import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveLimits } from "../contract/index.ts";
import { reserveWithBudget } from "./gate.ts";
import { openStore } from "./kit.ts";

const worker = fileURLToPath(new URL("./fixtures/worker.ts", import.meta.url));

type Answer = { allowed: boolean; usd?: number; reason?: string };

function start(db: string, task: string, go: string, limits: object, now?: string): { child: ChildProcess; ready: Promise<void>; answer: Promise<Answer> } {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", worker, db, task, go, JSON.stringify(limits), ...(now === undefined ? [] : [now])], { env: {}, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  let onReady: () => void = () => undefined;
  const ready = new Promise<void>((res) => { onReady = res; });
  child.stdout!.on("data", (d: Buffer) => { out += d.toString(); if (out.includes("ready\n")) onReady(); });
  const answer = new Promise<Answer>((res, rej) => {
    child.on("exit", (code) => (code === 0 ? res(JSON.parse(out.split("\n").filter(Boolean).at(-1)!) as Answer) : rej(new Error(`worker exited ${code}: ${out}`))));
  });
  return { child, ready, answer };
}

async function race(tasks: string[], limits: object, o: { now?: string; seed?: (store: ReturnType<typeof openStore>["store"], at: (iso: string) => void) => void } = {}): Promise<{ answers: Answer[]; spentOrReserved: number }> {
  const { store, dir, path, at } = openStore();
  for (const t of new Set(tasks)) store.createTask({ id: t, project: "p", maxRuns: 20 });
  o.seed?.(store, at);
  store.close();
  const go = join(dir, "go");
  const procs = tasks.map((t) => start(path, t, go, limits, o.now));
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

test("AC1 across midnight: a run reserved at 23:59 and still open counts on the next day, so two workers at 00:01 cannot overspend it", async () => {
  const limits = { run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 5 };
  const seeded = { id: 0 };
  const { answers, spentOrReserved } = await race(["p#1", "p#2"], limits, {
    now: "2026-12-25T00:01:00Z",
    seed: (store, at) => {
      at("2026-12-24T23:59:00Z");
      const r = reserveWithBudget({ store, limits: resolveLimits({ limits }), project: "p", taskId: "p#1", role: "implement", now: new Date("2026-12-24T23:59:00Z"), activeSwitch: () => undefined });
      assert.ok(r.allowed);
      seeded.id = r.run.id;
    },
  });
  assert.ok(seeded.id > 0);
  assert.equal(spentOrReserved, 2, "the open run holds 3 of the 5 USD of the 25th: 2 USD are left for both workers together");
  assert.deepEqual(answers.map((a) => a.allowed).sort(), [false, true]);
  assert.deepEqual(answers.filter((a) => !a.allowed).map((a) => a.reason), ["daily_budget"]);
});
