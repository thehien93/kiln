import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const IMAGE = "node:24-bookworm-slim";

async function docker(args: string[]): Promise<string> {
  const { stdout } = await exec("docker", args, { env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" } });
  return stdout.trim();
}

test("a kiln.test labelled container starts and is removed by exact name", async () => {
  const id = randomBytes(6).toString("hex");
  const name = `kiln-test-${id}`;
  const label = `kiln.test=${id}`;
  try {
    await docker(["run", "-d", "--name", name, "--label", label, IMAGE, "sleep", "60"]);
    const running = await docker(["ps", "--filter", `label=${label}`, "--format", "{{.Names}}"]);
    assert.equal(running, name);
  } finally {
    await docker(["rm", "-f", name]);
  }
  const left = await docker(["ps", "-a", "--filter", `label=${label}`, "--format", "{{.Names}}"]);
  assert.equal(left, "");
});
