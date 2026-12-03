import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArgs, createContainer, execInContainer, InvalidSpecError, WorkspaceError } from "../../src/workspace/index.ts";
import type { ContainerSpec } from "../../src/workspace/index.ts";

const SECRET = "sk-ant-unit-test-secret-0123456789";

// A fake docker: records argv and the content of --env-file, then fails and echoes the secret on stderr
// the way a careless tool might.
async function fakeDocker(dir: string): Promise<string> {
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const i = a.indexOf("--env-file");
const rec = { argv: a, envFile: i >= 0 ? a[i + 1] : null, content: i >= 0 ? fs.readFileSync(a[i + 1], "utf8") : null,
  mode: i >= 0 ? (fs.statSync(a[i + 1]).mode & 0o777) : null, env: Object.keys(process.env).sort() };
fs.appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify(rec) + "\\n");
if (a[0] === "create" || process.env.FAIL) { console.error("error: invalid value ${SECRET} for variable"); process.exit(1); }
process.exit(0);
`);
  await chmod(bin, 0o755);
  return bin;
}

const base = (bin: string): ContainerSpec => ({
  name: "c1", image: "img", labels: { "kiln.test": "x" }, network: "n", env: { ANTHROPIC_API_KEY: SECRET, PORT: "8080" }, bin,
});

test("the env goes through a 0600 file that is removed; no value is in the arguments; errors and the child env are clean", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-fake-"));
  try {
    process.env["KILN_UNIT_CANARY"] = "host-canary-value";
    const bin = await fakeDocker(dir);
    await assert.rejects(createContainer(base(bin)), (e: unknown) => {
      assert.ok(e instanceof WorkspaceError);
      assert.equal(e.code, "DOCKER_COMMAND_FAILED");
      assert.ok(!e.message.includes(SECRET), "secret must not be in the error");
      assert.ok(!String((e as { stack?: string }).stack).includes(SECRET));
      assert.match(e.message, /\[redacted\]/);
      return true;
    });
    const calls = (await readFile(join(dir, "calls.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const create = calls[0];
    assert.ok(!JSON.stringify(create.argv).includes(SECRET), "secret must not be in argv");
    assert.ok(!JSON.stringify(create.argv).includes("8080"));
    assert.equal(create.content, `ANTHROPIC_API_KEY=${SECRET}\nPORT=8080\n`);
    assert.equal(create.mode, 0o600);
    await assert.rejects(stat(create.envFile), "env file removed after the command");
    assert.ok(!create.env.includes("KILN_UNIT_CANARY"), "docker client does not inherit the host env");
    assert.ok(!create.env.includes("ANTHROPIC_API_KEY"), "docker client env does not hold the slot env either");
  } finally {
    delete process.env["KILN_UNIT_CANARY"];
    await rm(dir, { recursive: true, force: true });
  }
});

test("exec env, stdin flag and secret redaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-fake-"));
  try {
    const bin = await fakeDocker(dir);
    const handle = { name: "c1", bin, secrets: [] as string[] };
    const r = await execInContainer(handle, { args: ["git", "status"], env: { TOKEN: SECRET }, stdin: "in", user: "10001", cwd: "/work" });
    assert.equal(r.exitCode, 0);
    const call = JSON.parse((await readFile(join(dir, "calls.jsonl"), "utf8")).trim());
    assert.deepEqual(call.argv.slice(0, 7), ["exec", "-i", "--user", "10001", "--workdir", "/work", "--env-file"]);
    assert.deepEqual(call.argv.slice(8), ["c1", "git", "status"]);
    assert.ok(!JSON.stringify(call.argv).includes(SECRET));
    await assert.rejects(stat(call.envFile));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalid env names, values, mounts and ids are rejected with INVALID_SPEC", async () => {
  const bad: Array<Partial<ContainerSpec>> = [
    { env: { "A=B": "x" } }, { env: { A: "line1\nline2" } }, { env: { "1A": "x" } },
    { mounts: [{ type: "bind", source: "relative/path", target: "/x" }] },
    { mounts: [{ type: "bind", source: "/a,b", target: "/x" }] },
    { mounts: [{ type: "bind", source: "/var/run/docker.sock", target: "/x" }] },
    { mounts: [{ type: "volume", source: "../x", target: "/x" }] },
  ];
  for (const b of bad) {
    await assert.rejects(createContainer({ ...base("/nonexistent"), ...b }), (e: unknown) => e instanceof InvalidSpecError && e.code === "INVALID_SPEC");
  }
});

test("hardening flags are always present and cannot be left out by the spec", () => {
  const args = createArgs({ ...base("docker"), limits: { memory: "1g" } }, undefined).join(" ");
  for (const flag of ["--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--init", "--restart no", "--memory 1g", "--memory-swap 1g", "--pids-limit 512", "--cpus 2"]) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  assert.ok(!args.includes("seccomp"), "default seccomp profile: no custom or unconfined profile");
  assert.ok(!args.includes("--privileged"));
});
