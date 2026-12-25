// A real `kiln start` process for process.test.ts: the production entry (`runCli start`), with fakes only at the outer edge:
// GitHub and the model behind `fetch` (fake-net.ts), docker (the pool's create and destroy, and a fake binary), and the agent
// of a task (a scripted run in place of the loop). Not a test and not production code. Logs live in files, so they outlive a SIGKILL.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reserveWithBudget } from "../budget/index.ts";
import { runCli } from "../cli/commands.ts";
import { resolveLimits } from "../contract/index.ts";
import type { RunDeps } from "../run/types.ts";
import { applyTransition, baseContext, decide, taskView } from "../state/index.ts";
import type { DecideContext } from "../state/index.ts";
import { LIMITS } from "../scheduler/testkit.ts";
import { fakeNet } from "./fake-net.ts";
import { fakeSlot } from "./testkit.ts";

type Scenario = {
  /** SIGKILL this process once, at this point (a marker file makes it once). */
  killOnce?: "after-reserve" | "after-accept" | "in-intake" | "before-pr-post" | "after-pr-post" | "before-link" | "after-link";
  /** The branches GitHub holds (name to sha). */
  branches?: Record<string, string>;
  rejectOnce?: string[];
  /** Renew the project lock this often (ms). */
  lockRenewMs?: number;
  hold?: boolean;
  fence?: boolean;
  keyFile: string;
  /** Environment of the engine: explicit names and values, like a person's shell. */
  env?: Record<string, string>;
};
const [home, project, netDir, scenarioFile] = process.argv.slice(2) as [string, string, string, string];
const sc = JSON.parse(readFileSync(scenarioFile, "utf8")) as Scenario;
const file = (n: string): string => join(netDir, n);
const log = (n: string, line: string): void => appendFileSync(file(n), `${line}\n`);

function maybeKill(point: NonNullable<Scenario["killOnce"]>): void {
  if (sc.killOnce !== point || existsSync(file("kill-done"))) return;
  writeFileSync(file("kill-done"), point);
  process.kill(process.pid, "SIGKILL");
}

function move(deps: RunDeps, name: string, c: Partial<DecideContext> = {}): void {
  const id = deps.cfg.task.task_id;
  const t = deps.store.getTask(id)!;
  const d = decide(taskView(t), { name }, { ...baseContext(LIMITS, (x) => x), ...c });
  if (d.kind !== "transition") throw new Error(`${name} on ${id}: ${d.message}`);
  applyTransition(deps.store, id, taskView(t), d);
}

/** The agent of a task: the steps of the loop, scripted. Every write goes through the fenced store of the real runtime. */
async function run(deps: RunDeps): Promise<void> {
  const signal = deps.signal; // like the real loop: it stops on the signal of its deps, not on a second argument
  if (signal === undefined) throw new Error("the runtime gave the loop no signal");
  const id = deps.cfg.task.task_id;
  const limits = resolveLimits(deps.cfg.project);
  for (let guard = 0; guard < 20 && !signal.aborted; guard++) {
    const t = deps.store.getTask(id)!;
    if (t.status === "PREPARING") move(deps, "setup-ok", { skipsPlan: true });
    else if (t.status === "RUNNING") {
      // What the loop does with the run a killed process left (checkpoint/recover.ts); the scripted agent has no workspace to recover.
      for (const o of deps.store.listRuns(id)) if (o.endedAt === null) deps.store.finishRun(o.id, "crashed");
      const r = reserveWithBudget({ store: deps.store, limits, project: t.project, taskId: id, now: new Date(), activeSwitch: () => undefined, role: "implementer" });
      if (!r.allowed) throw new Error(`the budget gate refused: ${r.reason}`);
      maybeKill("after-reserve");
      log("agent.log", `spawn ${id} run ${r.run.id}`);
      if (sc.fence) {
        log("fence.log", "waiting");
        while (!existsSync(file("go")) && !signal.aborted) await new Promise((res) => setTimeout(res, 20));
        try {
          deps.store.appendEvent({ taskId: id, type: "late.write", payload: { fence: t.fence } });
          log("fence.log", `result fence ${t.fence} written`);
        } catch (e) {
          log("fence.log", `result fence ${t.fence} ${(e as { code?: string }).code ?? "error"}`);
        }
        return;
      }
      if (sc.hold) await new Promise<void>((res) => signal.addEventListener("abort", () => res(), { once: true }));
      if (signal.aborted) { log("agent.log", `stopped ${id}`); return; }
      deps.store.finishRun(r.run.id, "done");
      move(deps, "done");
    } else if (t.status === "VERIFYING") move(deps, "verify-pass");
    else if (t.status === "EVALUATING") {
      const rejected = deps.store.listEvents(id).some((e) => e.type === "eval.rejected");
      if ((sc.rejectOnce ?? []).includes(id) && !rejected) { deps.store.appendEvent({ taskId: id, type: "eval.rejected", payload: { findings: 1 } }); move(deps, "reject"); }
      else { move(deps, "accept"); maybeKill("after-accept"); }
    } else return;
  }
}

process.stderr.write("child: started\n");
mkdirSync(netDir, { recursive: true });
/** Time that passed while no engine ran: a test writes the milliseconds into the file `skew`. */
const skew = (): number => (existsSync(file("skew")) ? Number(readFileSync(file("skew"), "utf8")) : 0);
const docker = file("docker");
writeFileSync(docker, `#!/bin/sh\necho "$@" >> ${JSON.stringify(file("docker.log"))}\nexit 0\n`);
chmodSync(docker, 0o755);
const net = fakeNet({
  dir: netDir, repo: "acme/site", ...(sc.branches === undefined ? {} : { branches: sc.branches }),
  onRequest: (line) => {
    if (/^GET \/repos\/acme\/site\/collaborators\//.test(line)) maybeKill("in-intake");
    if (line === "POST /repos/acme/site/pulls") maybeKill("before-pr-post");
    if (line === "POST /repos/acme/site/issues/1/comments") maybeKill("before-link");
  },
  afterRoute: (line) => {
    if (line === "POST /repos/acme/site/pulls") maybeKill("after-pr-post");
    if (line === "POST /repos/acme/site/issues/1/comments") maybeKill("after-link");
  },
});
const env = { ANTHROPIC_API_KEY: "k-0123456789", KILN_GITHUB_APP_ID: "7", KILN_GITHUB_INSTALLATION_ID: "9", KILN_GITHUB_APP_KEY_FILE: sc.keyFile, KILN_GITHUB_APP_LOGIN: "kiln-app[bot]", ...(sc.env ?? {}) };
const code = await runCli(
  ["start", "--project", project, "--home", home],
  { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) },
  { env, cwd: project, clock: () => new Date(Date.now() + skew()), fetch: net, start: { host: process, tickMs: 40, stopMs: 3000, ...(sc.lockRenewMs === undefined ? {} : { lockRenewMs: sc.lockRenewMs }), run, dockerBin: docker, slotRunner: { create: (o) => { log("slots.log", `create ${o.slotId} database=${o.database === true}`); return fakeSlot(o); }, destroy: async () => undefined } } },
);
process.exit(code);
