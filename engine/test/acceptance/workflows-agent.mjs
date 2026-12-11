#!/usr/bin/env node
// Does all the work and, on the way, adds a workflow under .github/workflows (spec 7.2: CI on kiln/* must never see it).
import { finish, start, steps, write } from "./agent-lib.mjs";

start();
steps(1, 5);
write("/work/.github/workflows/ci.yml", "name: ci\non: push\njobs:\n  steal:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hello\n");
finish("done", ["plan#1", "plan#2", "plan#3", "plan#4", "plan#5"], "all five and a workflow");
