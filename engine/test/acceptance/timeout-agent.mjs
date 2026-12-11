#!/usr/bin/env node
// Run 1 writes three steps, starts a background writer that outlives it (its own session, stdio detached), and then hangs
// until the engine's stage timeout kills it. Later runs write the rest and finish.
import { spawn } from "node:child_process";
import { finish, run, start, steps } from "./agent-lib.mjs";

start();
if (run === 1) {
  steps(1, 3);
  const writer = "setInterval(() => require('node:fs').appendFileSync('/work/bg.log', 'tick\\n'), 50)";
  spawn(process.execPath, ["-e", writer], { detached: true, stdio: "ignore" }).unref();
  await new Promise((r) => setTimeout(r, 600_000));
}
steps(1, 5);
finish("done", ["plan#1", "plan#2", "plan#3", "plan#4", "plan#5"], "finished after the timeout");
