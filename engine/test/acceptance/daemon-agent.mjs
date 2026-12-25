#!/usr/bin/env node
// Run 1 leaves a daemon behind. Run 2 starts after a `setup` that planted another one: it reports which of the two it can find.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { finish, run, start, steps, write } from "./agent-lib.mjs";

const alive = (pat) => readdirSync("/proc").some((p) => {
  if (!/^\d+$/.test(p) || Number(p) === process.pid) return false;
  try { return readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").join(" ").includes(pat); } catch { return false; }
});
const seen = { run, setupDaemonAlive: alive("sleep 4003"), leftoverDaemonAlive: alive("sleep 4002") };
start();
if (run === 1) {
  steps(1, 3);
  spawn("sleep", ["4002"], { detached: true, stdio: "ignore" }).unref();
  write("/work/probe/run1.json", JSON.stringify(seen));
  finish("partial", ["plan#1", "plan#2", "plan#3"], "run 1");
} else {
  steps(4, 5);
  write("/work/probe/run2.json", JSON.stringify(seen));
  finish("done", ["plan#4", "plan#5"], "run 2");
}
