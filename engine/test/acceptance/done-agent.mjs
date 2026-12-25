#!/usr/bin/env node
// Does all five steps and says so: the agent CLI of the acceptance test of `kiln start`, in place of `claude -p`.
import { finish, start, steps } from "./agent-lib.mjs";

start();
steps(1, 5);
finish("done", ["plan#1", "plan#2", "plan#3", "plan#4", "plan#5"], "all five");
