import { commandArgv } from "../verify/index.ts";
import { checkTimeoutMs } from "../workspace/docker-cli.ts";
import type { GlobSet, TreeSource } from "../guardrails/index.ts";
import type { PrepareResult } from "./types.ts";
import { checkGitDir, restoreInstructionFiles } from "./scan.ts";
import type { Box } from "./scan.ts";

export type HomeFile = { path: string; content: string };

export type PrespawnPort = Box & {
  /** Kill every process in the runner and start it again: new process tree, empty tmpfs (HOME, /tmp). */
  killAll(): Promise<void>;
};

export type PrespawnInput = {
  workDir: string;
  /** Where the home files go: `$HOME` for Claude, `$CODEX_HOME` for Codex. */
  homeRoot: string;
  homeFiles: readonly HomeFile[];
  setup: string | undefined;
  tree: TreeSource;
  guard: GlobSet;
  setupTimeoutMs?: number;
};

const SETUP_HOME = "/tmp/kiln-setup-home";
const LOG_CHARS = 4000;

async function writeHomeFiles(box: Box, root: string, files: readonly HomeFile[]): Promise<void> {
  for (const f of files) {
    if (f.path.startsWith("/") || f.path.split("/").includes("..")) throw new Error(`home file path is not relative: ${f.path}`);
    const script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
    const r = await box.run(["sh", "-c", script, "sh", `${root}/${f.path}`], { stdin: f.content });
    if (r.exitCode !== 0) throw new Error(`could not write ${f.path} into the runner`);
  }
}

async function runSetup(box: Box, i: PrespawnInput): Promise<string | undefined> {
  if (i.setup === undefined) return undefined;
  const argv = commandArgv(i.setup, "commands.setup");
  const timeoutMs = checkTimeoutMs(i.setupTimeoutMs ?? 30 * 60_000, "setupTimeoutMs");
  const env = { HOME: SETUP_HOME };
  await box.run(["mkdir", "-p", SETUP_HOME]);
  const r = await box.run(argv, { env, cwd: i.workDir, timeoutMs, maxOutputBytes: 1024 * 1024 });
  await box.run(["rm", "-rf", "--", SETUP_HOME]);
  if (r.exitCode === 0) return undefined;
  const text = `${r.stdout.toString("utf8")}\n${r.stderr.toString("utf8")}`;
  return `setup exited ${r.exitCode}: ${text.replace(/[^\x20-\x7e\n]+/g, " ").trim().slice(-LOG_CHARS)}`;
}

/**
 * Spec 7.4 rule 2, in this order: (a) kill every process; (b) `setup` with a throwaway HOME (implement only);
 * (c) kill every process again (daemons of `setup`); (d) rebuild HOME and CODEX_HOME (the restart empties the
 * tmpfs) and write the worker files; (e) scan the workspace without git and put instruction files back to the
 * assigned SHA. The caller spawns after this returns ok (f). `steps` names what ran, in order.
 */
export async function prespawn(box: PrespawnPort, i: PrespawnInput): Promise<PrepareResult> {
  checkTimeoutMs(i.setupTimeoutMs ?? 30 * 60_000, "setupTimeoutMs");
  const steps: string[] = [];
  const mark = (s: string): void => void steps.push(s);
  await box.killAll();
  mark("kill");
  const failed = await runSetup(box, i);
  if (i.setup !== undefined) mark("setup");
  if (failed !== undefined) return { ok: false, kind: "setup_failed", detail: failed, steps };
  await box.killAll();
  mark("kill");
  await writeHomeFiles(box, i.homeRoot, i.homeFiles);
  mark("home");
  const bad = await checkGitDir(box, i.workDir);
  if (bad !== undefined) return { ok: false, kind: "guardrail", detail: bad, steps };
  const scan = await restoreInstructionFiles(box, i.workDir, i.tree, i.guard);
  mark("scan");
  if (scan.violations.length > 0) {
    const what = scan.violations.slice(0, 5).map((v) => `${v.file} -> ${v.target} (${v.reason})`).join("; ");
    return { ok: false, kind: "guardrail", detail: `instruction files import unguarded files: ${what}`, steps };
  }
  return { ok: true, steps, restored: [...scan.restored, ...scan.removed].sort() };
}
