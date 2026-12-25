import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHILD = fileURLToPath(new URL("./exit-child.ts", import.meta.url));

for (const what of ["keep", "slots"]) {
  test(`a pending ${what === "keep" ? "lock renewal" : "removal time limit"} never keeps the process alive: the child ends by itself`, async () => {
    const child = spawn(process.execPath, [CHILD, what], { env: { PATH: process.env["PATH"] ?? "" }, stdio: "ignore" });
    const outcome = await new Promise<string>((res) => {
      const t = setTimeout(() => { child.kill("SIGKILL"); res("still running after 6 s"); }, 6000);
      child.once("exit", (code) => { clearTimeout(t); res(code === 0 ? "ended" : `exit ${code}`); });
    });
    assert.equal(outcome, "ended");
  });
}
