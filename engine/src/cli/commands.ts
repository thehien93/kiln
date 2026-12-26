import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { CodexPricing } from "../adapters/agent/index.ts";
import { DOCTOR_USAGE, doctorCommand, installCommand } from "../doctor/index.ts";
import type { InstallHooks } from "../doctor/install.ts";
import { run as entryRun } from "../entry.ts";
import type { Io } from "../entry.ts";
import { runTask } from "../run/loop.ts";
import { recoverEngine } from "../run/recovery.ts";
import { openRuntime } from "../run/runtime.ts";
import type { Runtime, RuntimeOptions } from "../run/runtime.ts";
import { oneLine, pause, resume } from "../run/switches.ts";
import { budgetLine, projectKnown } from "./budget-line.ts";
import { reportCommand } from "./report.ts";
import { REVERTS_USAGE, revertsCommand } from "./reverts.ts";
import { START_USAGE, startCommand } from "./start.ts";
import type { StartSeams } from "./start.ts";
import { BREAKER_USAGE, breakerCommand } from "./breaker.ts";
import { SLOTS_USAGE, slotsCommand } from "./slots.ts";
import type { ClearSlot } from "./slots.ts";
import { ABANDON_USAGE, abandonCommand } from "./abandon.ts";
import { RESUME_TASK_USAGE, resumeTaskCommand } from "./resume-task.ts";
import type { ActSeams } from "./task-act.ts";
import { statusCommand } from "./status.ts";
import type { EndStatus } from "../run/types.ts";

export const EXIT: Record<EndStatus, number> = { done: 0, paused: 3, blocked: 4 };
const USAGE_ERROR = 2;
const FAILED = 1;

export type CliContext = {
  /** The environment variables the CLI may read, as a plain object (the caller passes `process.env`). */
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  clock: () => Date;
  /** Test seam: builds the runtime from the options. Default: openRuntime. */
  open?: (o: RuntimeOptions) => Promise<Runtime>;
  /** Test seam: the fetch that install and doctor use for GitHub. Default: the global fetch. */
  fetch?: typeof fetch;
  /** Test seam: the race window of `kiln install`. */
  installHooks?: InstallHooks;
  /** Test seams of `kiln start`. */
  start?: StartSeams;
  /** Test seams of `kiln resume` and `kiln abandon`. */
  act?: ActSeams;
  /** Test seam: what `kiln slots clear` calls to remove a slot. It asks for the project lock proof, like the real one. */
  clearSlot?: ClearSlot;
};

export const COMMANDS_USAGE = `  run <task.yaml>   Run one task to done, blocked or paused
      --repo <path|url>      product repo to fetch (default: the current directory)
      --base <branch>        base branch (default: main)
      --plan <plan.json>     freeze this plan as the contract (without it a planner run writes the plan)
      --allow <host:port>    extra egress allowlist entry (repeatable)
      --codex-pricing <file> JSON prices, to check the cost of a Codex run
      --home <dir>           KILN_HOME (default: $KILN_HOME or ~/.kiln)
  pause [--project <id>]    Stop the next agent spawn (a flag file). A project is known when this home has run it
                            or ./.kiln/project.yaml has its id; shows the daily budget
  resume [--project <id>]   Remove the flags that "kiln pause" wrote, and only those
  status [--home <dir>] [--tz <zone>]   Tasks per state, runs, blocked tasks, kill switches, cost today (read only)
  report --date YYYY-MM-DD [--tz <zone>] [--home <dir>]   Daily metrics report in markdown (zone default: UTC)
${RESUME_TASK_USAGE}
${ABANDON_USAGE}
${REVERTS_USAGE}
${START_USAGE}
${SLOTS_USAGE}
${BREAKER_USAGE}
${DOCTOR_USAGE}`;

function homeOf(flag: string | undefined, ctx: CliContext): string {
  return flag ?? ctx.env["KILN_HOME"] ?? join(homedir(), ".kiln");
}

function pricingFrom(file: string): CodexPricing {
  const j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const keys = ["inputPerMTok", "cachedInputPerMTok", "outputPerMTok"] as const;
  for (const k of keys) if (typeof j[k] !== "number" || !Number.isFinite(j[k]) || (j[k] as number) < 0) throw new Error(`${file}: ${k} must be a non-negative number`);
  return { inputPerMTok: j["inputPerMTok"] as number, cachedInputPerMTok: j["cachedInputPerMTok"] as number, outputPerMTok: j["outputPerMTok"] as number };
}

async function runCommand(args: string[], io: Io, ctx: CliContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { repo: { type: "string" }, base: { type: "string" }, plan: { type: "string" }, home: { type: "string" }, allow: { type: "string", multiple: true }, "codex-pricing": { type: "string" } },
  });
  const [taskFile, extra] = positionals;
  if (taskFile === undefined || extra !== undefined) {
    io.stderr("kiln run: expected exactly one task.yaml\n");
    return USAGE_ERROR;
  }
  const options: RuntimeOptions = {
    taskFile, repo: values.repo ?? ctx.cwd, baseBranch: values.base ?? "main", home: homeOf(values.home, ctx), env: ctx.env, clock: ctx.clock, notify: io.stderr,
    ...(values.plan === undefined ? {} : { planFile: values.plan }), ...(values.allow === undefined ? {} : { allow: values.allow }),
    ...(values["codex-pricing"] === undefined ? {} : { codexPricing: pricingFrom(values["codex-pricing"]) }),
  };
  const rt = await (ctx.open ?? openRuntime)(options);
  try {
    const swept = await recoverEngine(rt.deps);
    for (const f of swept.failed) io.stderr(`kiln: could not remove the left-over folder ${f.dir}: ${f.error}\n`);
    const end = await runTask(rt.deps);
    io.stdout(`kiln: ${end.status}: ${end.reason}${end.detail === "" ? "" : `: ${end.detail}`}\n`);
    return EXIT[end.status];
  } finally {
    rt.close();
  }
}

function switchCommand(kind: "pause" | "resume", args: string[], io: Io, ctx: CliContext): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: "string" }, home: { type: "string" } } });
  if (positionals.length > 0) {
    io.stderr(`kiln ${kind}: unexpected argument ${positionals[0]}\n`);
    return USAGE_ERROR;
  }
  const home = homeOf(values.home, ctx);
  if (values.project !== undefined && !projectKnown(home, values.project, ctx.cwd)) {
    io.stderr(`kiln ${kind}: unknown project ${JSON.stringify(values.project)}: no ${join(home, "projects", values.project)} (made by a first run) and no .kiln/project.yaml with that id in ${ctx.cwd}\n`);
    return FAILED;
  }
  const budget = values.project === undefined ? "" : `${budgetLine(home, values.project, ctx.cwd, ctx.clock())}\n`;
  if (kind === "pause") {
    const by = oneLine(ctx.env["KILN_USER"] ?? ctx.env["USER"] ?? "unknown");
    io.stdout(`kiln: paused (${pause(home, values.project, ctx.clock(), by)}) by ${by} at ${ctx.clock().toISOString()}: the next agent spawn${values.project === undefined ? "" : ` of project ${values.project}`} is blocked\n${budget}`);
    return 0;
  }
  const removed = resume(home, values.project);
  io.stdout(`${removed.length === 0 ? "kiln: no pause flag was set" : `kiln: resumed (removed ${removed.join(", ")})`}\n${budget}`);
  return 0;
}

/** `kiln resume <task>` has a positional argument; `kiln resume [--project <id>]` (the kill switch) has none. Flags that take a value are skipped. */
function hasTarget(args: readonly string[]): boolean {
  const withValue = new Set(["--project", "--home", "--head", "--repo", "--base"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (withValue.has(a)) { i++; continue; }
    if (!a.startsWith("-")) return true;
  }
  return false;
}

/** The CLI. Commands that start no process fall through to the help and unknown-command handling of entry.ts. */
export async function runCli(args: readonly string[], io: Io, ctx: CliContext): Promise<number> {
  const [cmd, ...rest] = args;
  try {
    if (cmd === "run") return await runCommand(rest, io, ctx);
    if (cmd === "start") return await startCommand(rest, io, ctx);
    if (cmd === "install") return await installCommand(rest, io, ctx);
    if (cmd === "doctor") return await doctorCommand(rest, io, ctx);
    if (cmd === "resume" && hasTarget(rest)) return await resumeTaskCommand(rest, io, ctx);
    if (cmd === "abandon") return await abandonCommand(rest, io, ctx);
    if (cmd === "pause" || cmd === "resume") return switchCommand(cmd, rest, io, ctx);
    if (cmd === "status") return statusCommand(rest, io, ctx, join(homedir(), ".kiln"));
    if (cmd === "report") return reportCommand(rest, io, ctx, join(homedir(), ".kiln"));
    if (cmd === "slots") return await slotsCommand(rest, io, { ...ctx, ...(ctx.clearSlot === undefined ? {} : { clear: ctx.clearSlot }) }, join(homedir(), ".kiln"));
    if (cmd === "breaker") return breakerCommand(rest, io, ctx, join(homedir(), ".kiln"));
    if (cmd === "reverts") return await revertsCommand(rest, io, ctx, join(homedir(), ".kiln"));
  } catch (e) {
    io.stderr(`kiln ${cmd}: ${e instanceof Error ? e.message : String(e)}\n`);
    return (e as { code?: string }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? USAGE_ERROR : FAILED;
  }
  return entryRun(args, io);
}
