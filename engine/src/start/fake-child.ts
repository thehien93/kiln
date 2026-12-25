// A real `kiln start` process with fakes behind its interfaces, for process.test.ts. Not a test and not production code.
// The tracker, GitHub and agent fakes keep their logs in files of the home, so they outlive a SIGKILL of this process.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reserveWithBudget } from "../budget/index.ts";
import { resolveLimits } from "../contract/index.ts";
import { applyTransition, baseContext, decide, taskView } from "../state/index.ts";
import type { DecideContext } from "../state/index.ts";
import { createManagedPool } from "../scheduler/index.ts";
import type { RunContext } from "../scheduler/index.ts";
import { LIMITS } from "../scheduler/testkit.ts";
import { listTasks, Store } from "../store/index.ts";
import type { Task } from "../store/index.ts";
import { dispatchGates } from "./gates.ts";
import { startEngine } from "./engine.ts";
import { makeReporter } from "./report.ts";
import { installShutdown } from "./signals.ts";
import { fakeSlot } from "./testkit.ts";

type Scenario = {
  project: string;
  tickets: { id: string; dependsOn: string[] }[];
  rejectOnce: string[];
  /** SIGKILL this process once, at this point (a marker file makes it once). */
  killOnce?: "after-reserve" | "after-accept" | "after-pr-create";
  /** The agent waits for the shutdown instead of finishing. */
  hold?: boolean;
  /** After the reservation, wait for the file `go` (the test takes the lease away meanwhile), then try one write through the fence. */
  fence?: boolean;
  limits?: { daily_budget_usd?: number };
};
const [home, scenarioFile] = process.argv.slice(2) as [string, string];
const sc = JSON.parse(readFileSync(scenarioFile, "utf8")) as Scenario;
const file = (n: string): string => join(home, n);
const log = (n: string, line: string): void => appendFileSync(file(n), `${line}\n`);
const readJson = <T>(n: string, d: T): T => (existsSync(file(n)) ? (JSON.parse(readFileSync(file(n), "utf8")) as T) : d);
const MERGE_SHA = "a".repeat(40);

function maybeKill(point: NonNullable<Scenario["killOnce"]>): void {
  if (sc.killOnce !== point || existsSync(file("kill-done"))) return;
  writeFileSync(file("kill-done"), point);
  process.kill(process.pid, "SIGKILL");
}

mkdirSync(home, { recursive: true });
const store = Store.open(file("kiln.sqlite"), { clock: () => new Date(), busyTimeoutMs: 10_000 });
const limits = resolveLimits({ limits: sc.limits ?? {} });
const ctl = new AbortController();
installShutdown(ctl, process, (s) => process.stderr.write(s));
const rep = makeReporter({ store, project: sc.project, redact: (t) => t, line: (s) => process.stderr.write(s) });
const pool = createManagedPool({ store, projectId: sc.project, size: 3, slot: {} as never, report: () => undefined, create: fakeSlot, destroy: async () => undefined });

function move(ctx: RunContext, id: string, name: string, c: Partial<DecideContext> = {}): void {
  ctx.write(() => {
    const t = store.getTask(id)!;
    const d = decide(taskView(t), { name }, { ...baseContext(LIMITS, (x) => x), ...c });
    if (d.kind !== "transition") throw new Error(`${name} on ${id}: ${d.message}`);
    applyTransition(store, id, taskView(t), d);
  });
}

async function agent(ctx: RunContext, t: Task): Promise<void> {
  const r = ctx.write(() => reserveWithBudget({ store, limits, project: t.project, taskId: t.id, now: new Date(), activeSwitch: () => undefined, role: "implementer" }));
  if (!r.allowed) throw new Error(`the budget gate refused: ${r.reason}`);
  maybeKill("after-reserve");
  log("agent.log", `spawn ${t.id} run ${r.run.id}`);
  if (sc.fence) {
    log("fence.log", "waiting");
    while (!existsSync(file("go")) && !ctx.signal.aborted) await new Promise((res) => setTimeout(res, 20));
    try {
      ctx.write(() => store.appendEvent({ taskId: t.id, type: "late.write", payload: { fence: ctx.task.fence } }));
      log("fence.log", `result fence ${ctx.task.fence} written`);
    } catch (e) {
      log("fence.log", `result fence ${ctx.task.fence} ${(e as { code?: string }).code ?? "error"}`);
    }
    return;
  }
  if (sc.hold) await new Promise<void>((res) => ctx.signal.addEventListener("abort", () => res(), { once: true }));
  ctx.write(() => store.finishRun(r.run.id, "done"));
}

async function runTask(ctx: RunContext): Promise<void> {
  const id = ctx.task.id;
  for (let guard = 0; guard < 20 && !ctx.signal.aborted; guard++) {
    const t = store.getTask(id)!;
    ctx.event();
    if (t.status === "PREPARING") move(ctx, id, "setup-ok", { skipsPlan: true });
    else if (t.status === "RUNNING") { await agent(ctx, t); if (ctx.signal.aborted) return; move(ctx, id, "done"); }
    else if (t.status === "VERIFYING") move(ctx, id, "verify-pass");
    else if (t.status === "EVALUATING") {
      const rejected = store.listEvents(id).some((e) => e.type === "eval.rejected");
      if (sc.rejectOnce.includes(id) && !rejected) { ctx.write(() => store.appendEvent({ taskId: id, type: "eval.rejected", payload: { findings: 1 } })); move(ctx, id, "reject"); }
      else { move(ctx, id, "accept"); maybeKill("after-accept"); }
    } else return;
  }
}

/** Stand-ins for #167 (intake) and #169 (the draft PR), and a person who merges: all idempotent, all in the tick. */
async function tick(): Promise<void> {
  for (const t of sc.tickets) {
    if (store.getTask(t.id) !== undefined) continue;
    store.createTask({ id: t.id, project: sc.project, maxRuns: 20 });
    const task = store.getTask(t.id)!;
    const d = decide(taskView(task), { name: "readiness-ok" }, baseContext(LIMITS, (x) => x));
    if (d.kind === "transition") applyTransition(store, t.id, taskView(task), d);
  }
  for (const t of listTasks(store)) {
    if (t.project !== sc.project || t.status !== "PR_OPEN") continue;
    const events = store.listEvents(t.id);
    if (!events.some((e) => e.type === "pr.opened")) {
      const prs = readJson<{ number: number; branch: string }[]>("github.json", []);
      let pr = prs.find((p) => p.branch === t.id);
      if (pr === undefined) {
        pr = { number: prs.length + 1, branch: t.id };
        writeFileSync(file("github.json"), JSON.stringify([...prs, pr]));
        log("github.log", `create ${t.id}`);
        maybeKill("after-pr-create");
      }
      store.appendEvent({ taskId: t.id, type: "pr.opened", payload: { number: pr.number, url: `https://example.test/pr/${pr.number}`, headSha: MERGE_SHA } });
    }
    if (readJson<string[]>("merge.json", []).includes(t.id) && !events.some((e) => e.type === "task.merged")) {
      store.appendEvent({ taskId: t.id, type: "task.merged", payload: { mergeSha: MERGE_SHA, prHeadSha: MERGE_SHA, builtOn: [], by: "human" } });
    }
  }
}

const deps = {
  store, dependsOn: (t: Task) => sc.tickets.find((x) => x.id === t.id)?.dependsOn ?? [], slotAvailable: () => true,
  ...dispatchGates({ store, project: sc.project, home, limits, clock: () => new Date(), redact: (t) => t, rep }),
  limits: { global: 10, perProject: 10 }, decideLimits: LIMITS, redact: (t: string) => t, leaseMs: 1000,
};
// A run that a killed engine left open is closed at the start (what `recoverEngine` does in production); the lease takes care of the task.
const recover = async (): Promise<void> => { for (const r of store.listOpenRuns()) store.finishRun(r.id, "crashed"); };

const code = await startEngine({
  project: sc.project, store, signal: ctl.signal, redact: (t) => t, line: (s) => process.stderr.write(s),
  checkConfig: async () => [], recover, leftoverSlots: async () => undefined, tick, tickMs: 40, stopMs: 3000,
  workers: { deps, runTask, slots: { pool, alert: () => undefined }, pollMs: 20, heartbeatMs: 100, stallMs: 400, stallCheckMs: 50 },
  stage: (s) => process.stdout.write(`stage ${s}\n`),
});
process.stdout.write(`holders ${JSON.stringify(pool.holders())}\n`);
store.close();
process.exit(code);
