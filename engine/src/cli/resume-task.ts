import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { acceptDossier } from "../checkpoint/index.ts";
import { DossierError, heaviestEvidence } from "../dossier/index.ts";
import type { Io } from "../entry.ts";
import { redactorOf } from "../run/clean.ts";
import { openRuntime } from "../run/runtime.ts";
import type { Runtime, RuntimeOptions } from "../run/runtime.ts";
import { tryMove } from "../run/transition.ts";

export const RESUME_TASK_USAGE = `  resume <task.yaml> [--repo <path|url>] [--base <branch>] [--home <dir>]   The act of a person after the engine found the dossier of the task changed
                            outside the engine: shows the paths that differ from the last expected state, takes the dossier as it is
                            (the next run and the recovery compare with it) and puts the blocked task back in the queue`;

type Open = (o: RuntimeOptions) => Promise<Runtime>;

/**
 * `kiln resume <task.yaml>`: it opens the runtime like `kiln run` does, so it holds the task lock: while an engine works on the task it
 * cannot open. The engine itself never accepts a difference; only this command does.
 */
export async function resumeTaskCommand(args: string[], io: Io, ctx: { env: Readonly<Record<string, string | undefined>>; cwd: string; clock: () => Date; open?: Open }): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { repo: { type: "string" }, base: { type: "string" }, home: { type: "string" } } });
  const [taskFile, extra] = positionals;
  if (taskFile === undefined || extra !== undefined) {
    io.stderr("kiln resume: expected exactly one task.yaml\n");
    return 2;
  }
  const home = values.home ?? ctx.env["KILN_HOME"] ?? join(homedir(), ".kiln");
  const rt = await (ctx.open ?? openRuntime)({ taskFile, repo: values.repo ?? ctx.cwd, baseBranch: values.base ?? "main", home, env: ctx.env, clock: ctx.clock, notify: io.stderr });
  try {
    let a;
    try {
      a = await acceptDossier(rt.deps.store, rt.deps.dossier, redactorOf(rt.deps.agentEnv));
    } catch (e) {
      if (!(e instanceof DossierError) || e.code !== "too_large") throw e;
      const heavy = heaviestEvidence(rt.deps.dossier).map((w) => `${w.path} (${w.entries} paths, ${Math.ceil(w.bytes / 1024)} KiB)`);
      io.stderr(`kiln resume: ${e.message}. The dossier is over the bound of a snapshot, so it cannot be accepted as it is. Remove old evidence that nobody needs (one folder of evidence/ per run, in ${rt.deps.dossier.root}), then run this command again.${heavy.length === 0 ? "" : ` Heaviest: ${heavy.join(", ")}.`}\n`);
      return 1;
    }
    if (!a.pending) {
      io.stdout("kiln: nothing to accept: no difference of the dossier waits for a person\n");
      return 0;
    }
    if (a.equalsExpected) io.stdout("kiln: the dossier equals the last expected state again (the foreign change was undone)\n");
    for (const [kind, paths] of [["changed", a.listed.changed], ["added", a.listed.added], ["removed", a.listed.removed]] as const) {
      if (paths.length > 0) io.stdout(`kiln: ${kind}: ${paths.join(", ")}\n`);
    }
    if (a.listed.more > 0) io.stdout(`kiln: and ${a.listed.more} more\n`);
    const moved = tryMove(rt.deps, "resume");
    io.stdout(`kiln: accepted the dossier (${a.checksum.slice(0, 12)}); ${moved === undefined ? "the task was not blocked: nothing else changed" : `the task is ${moved.to}: run it again with kiln run`}\n`);
    return 0;
  } finally {
    rt.close();
  }
}
