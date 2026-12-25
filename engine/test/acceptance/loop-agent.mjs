#!/usr/bin/env node
// An implementer that needs more than one try: run 1 leaves a file that the V3 check refuses, the next run removes it after it read
// the verify finding in its brief, and the last run fixes what the evaluator rejected. It decides from the files in /work, so it
// does not depend on how runs are numbered (the evaluator takes run labels too).
import { existsSync, rmSync } from "node:fs";
import { brief, finish, start, steps, write } from "./agent-lib.mjs";

const seen = (name) => existsSync(`/work/${name}`);
start();
if (!seen("src/step1.txt")) {
  steps(1, 3);
  write("/work/src/bad.txt", "this makes V3 fail\n");
  finish("partial", ["plan#1", "plan#2", "plan#3"], "run 1 left src/bad.txt");
} else if (seen("src/bad.txt")) {
  rmSync("/work/src/bad.txt");
  write("/work/probe/saw-verify-finding.txt", `${/V3/.test(brief)}\n`);
  finish("partial", ["plan#1", "plan#2", "plan#3"], "removed src/bad.txt");
} else if (!seen("src/step5.txt")) {
  steps(4, 5);
  finish("done", ["plan#4", "plan#5"], "steps 4 and 5");
} else {
  write("/work/src/fixed.txt", "fixed what the evaluator found\n");
  write("/work/probe/saw-evaluator-finding.txt", `${brief.includes("FINDING-MARK")}\n`);
  finish("done", [], "fixed the finding");
}
