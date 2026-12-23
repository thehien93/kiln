import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { probe } from "./probe.ts";

// L126/L129: a probe that times out issues no side effect on the container, at any start speed.
test("a probe that times out only reports: the fake docker saw one exec and no kill, start, restart, stop, rm or run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-probe-"));
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh\necho "$@" >> ${dir}/log.txt\ncase "$1" in exec) exec sleep 30;; esac\nexit 0\n`);
  await chmod(bin, 0o755);
  await assert.rejects(probe({ name: "c1", bin, secrets: [] }, ["sleep", "5"], 300), /did not answer within 300 ms/);
  const calls = (await readFile(join(dir, "log.txt"), "utf8")).trim().split("\n");
  assert.deepEqual(calls, ["exec c1 sleep 5"]);
  for (const verb of ["kill", "start", "restart", "stop", "rm", "run", "create"]) assert.ok(!calls.some((l) => l.split(" ")[0] === verb), verb);
});

test("a probe returns output and the exit code, also when the exit code is not 0", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-probe-"));
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh\necho out\necho err >&2\nexit 3\n`);
  await chmod(bin, 0o755);
  assert.deepEqual(await probe({ name: "c1", bin, secrets: [] }, ["x"]), { stdout: "out\n", stderr: "err\n", exitCode: 3 });
});
