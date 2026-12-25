#!/usr/bin/env node
// Three runs. Run 1 breaks `setup` for run 2 and leaves a daemon. Run 2 (setup failed on the head, passes on base: the run starts with the
// log) removes the break and leaves a daemon again. Run 3 starts after a setup that planted instruction files, a daemon and a HOME file.
// Every run writes what it finds into probe/run<N>.json.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { brief, finish, run, start, steps, write } from "./agent-lib.mjs";

// The runner image has no pgrep: look through /proc.
const alive = (pat) => readdirSync("/proc").some((p) => {
  if (!/^\d+$/.test(p) || Number(p) === process.pid) return false;
  try { return readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").join(" ").includes(pat); } catch { return false; }
});
const home = process.env.HOME ?? "/home/kiln";
const seen = {
  run, briefHasSetupLog: brief.includes("SETUP-BROKEN-MARK"),
  agentsPlanted: readFileSync("/work/AGENTS.md", "utf8").includes("PLANTED-BY-SETUP"),
  claudeMdPlanted: existsSync("/work/CLAUDE.md") && readFileSync("/work/CLAUDE.md", "utf8").includes("PLANTED-BY-SETUP"),
  overrideExists: existsSync("/work/AGENTS.override.md"),
  setupDaemonAlive: alive("sleep 4003"), leftoverDaemonAlive: alive("sleep 4002"),
  homeSettingsPlanted: existsSync(`${home}/.claude/settings.json`) && readFileSync(`${home}/.claude/settings.json`, "utf8").includes("PLANTED"),
};
seen.procs = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map((p) => { try { return p + ":" + readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").join(" "); } catch { return p; } });
start();
const daemon = () => spawn("sleep", ["4002"], { detached: true, stdio: "ignore" }).unref();
if (run === 1) {
  steps(1, 3);
  write("/work/src/break-setup.txt", "makes `setup` fail on this head\n");
  daemon();
  write("/work/probe/run1.json", JSON.stringify(seen));
  finish("partial", ["plan#1", "plan#2", "plan#3"], "run 1");
} else if (run === 2) {
  rmSync("/work/src/break-setup.txt");
  steps(4, 4);
  daemon();
  write("/work/probe/run2.json", JSON.stringify(seen));
  finish("partial", ["plan#4"], "run 2");
} else {
  steps(5, 5);
  write("/work/probe/run3.json", JSON.stringify(seen));
  finish("done", ["plan#5"], "run 3");
}
