import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArgs, createContainer, createSlot, execInContainer, InvalidSpecError, WorkspaceError } from "../../src/workspace/index.ts";
import type { ContainerSpec } from "../../src/workspace/index.ts";

const SECRET = ["sk", "ant", "unit-test-secret-0123456789"].join("-");

// A fake docker (a shell script, so no node shim sits between it and the fd): records argv, the env names of
// the client and what it reads from the --env-file path, then fails and echoes the secret on stderr the
// way a careless tool might.
async function fakeDocker(dir: string): Promise<string> {
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh
D=${dir}
n=$(ls "$D" | grep -c '^argv')
printf '%s\\n' "$@" > "$D/argv.$n"
env | cut -d= -f1 | sort > "$D/envnames.$n"
prev=""
for a in "$@"; do
  if [ "$prev" = "--env-file" ]; then cat "$a" > "$D/content.$n"; fi
  prev="$a"
done
if [ "$1" = create ] || [ -n "$FAIL" ]; then echo "error: invalid value ${SECRET} for variable" >&2; exit 1; fi
exit 0
`);
  await chmod(bin, 0o755);
  return bin;
}

interface Call { argv: string[]; content: string | null; envNames: string[] }
async function calls(dir: string): Promise<Call[]> {
  const names = (await readdir(dir)).filter((n) => n.startsWith("argv.")).sort((x, y) => Number(x.slice(5)) - Number(y.slice(5)));
  const out: Call[] = [];
  for (const f of names) {
    const n = f.slice(5);
    out.push({
      argv: (await readFile(join(dir, f), "utf8")).split("\n").slice(0, -1),
      content: await readFile(join(dir, `content.${n}`), "utf8").catch(() => null),
      envNames: (await readFile(join(dir, `envnames.${n}`), "utf8")).split("\n").filter(Boolean),
    });
  }
  return out;
}

const base = (bin: string): ContainerSpec => ({
  name: "c1", image: "img", labels: { "kiln.test": "x" }, network: "n", env: { ANTHROPIC_API_KEY: SECRET, PORT: "8080" }, bin,
});

test("the env goes through an unlinked fd: no value in the arguments, no file on disk, errors and the child env are clean", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-fake-"));
  const before = (await readdir(tmpdir())).filter((n) => n.startsWith("kiln-env"));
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
    const create = (await calls(dir))[0]!;
    assert.ok(!JSON.stringify(create.argv).includes(SECRET), "secret must not be in argv");
    assert.ok(!JSON.stringify(create.argv).includes("8080"));
    assert.ok(create.argv.includes("/dev/fd/3"), "the env is read from the client's fd 3");
    assert.equal(create.content, `ANTHROPIC_API_KEY=${SECRET}\nPORT=8080\n`);
    assert.deepEqual((await readdir(tmpdir())).filter((n) => n.startsWith("kiln-env")), before, "no env file was written to the temp dir");
    assert.ok(!create.envNames.includes("KILN_UNIT_CANARY"), "docker client does not inherit the host env");
    assert.ok(!create.envNames.includes("ANTHROPIC_API_KEY"), "docker client env does not hold the slot env either");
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
    const r = await execInContainer(handle, { args: ["git", "status"], env: { TOKEN: SECRET }, stdin: "in", cwd: "/work" });
    assert.equal(r.exitCode, 0);
    const call = (await calls(dir))[0]!;
    assert.deepEqual(call.argv, ["exec", "-i", "--workdir", "/work", "--env-file", "/dev/fd/3", "c1", "git", "status"]);
    assert.equal(call.content, `TOKEN=${SECRET}\n`);
    assert.ok(!JSON.stringify(call.argv).includes(SECRET));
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
  const args = createArgs({ ...base("docker"), limits: { memory: "1g" } }, false).join(" ");
  for (const flag of ["--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--init", "--restart no", "--memory 1g", "--memory-swap 1g", "--pids-limit 512", "--cpus 2"]) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  assert.ok(!args.includes("seccomp"), "default seccomp profile: no custom or unconfined profile");
  assert.ok(!args.includes("--privileged"));
});

test("a throwing output callback gives EXEC_CALLBACK_FAILED with the secret redacted, and the runner is killed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-fake-"));
  try {
    const bin = join(dir, "docker");
    await writeFile(bin, `#!/bin/sh\necho "$@" >> ${JSON.stringify(join(dir, "argv.txt"))}\n[ "$1" = exec ] && echo some-output; [ "$1" = inspect ] && echo true\nexit 0\n`);
    await chmod(bin, 0o755);
    const handle = { name: "c1", bin, secrets: [SECRET] };
    await assert.rejects(
      execInContainer(handle, { args: ["x"], env: { OTHER: "another-secret-value" }, onStdout: () => { throw new Error(`leak ${SECRET} and another-secret-value`); } }),
      (e: unknown) => {
        assert.ok(e instanceof WorkspaceError);
        assert.equal(e.code, "EXEC_CALLBACK_FAILED");
        assert.ok(!e.message.includes(SECRET) && !e.message.includes("another-secret-value"), e.message);
        return true;
      },
    );
    assert.match(await readFile(join(dir, "argv.txt"), "utf8"), /kill --signal KILL c1/, "the runner was killed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("limits that are zero, negative, unlimited or not numbers are INVALID_SPEC", () => {
  const bad = [{ memory: "0" }, { memory: "-1g" }, { memory: "unlimited" }, { memory: "" }, { memory: "1.5g" }, { pids: 0 }, { pids: -1 }, { pids: 1.5 },
    { pids: Number.POSITIVE_INFINITY }, { cpus: 0 }, { cpus: -2 }, { cpus: Number.NaN }, { cpus: Number.POSITIVE_INFINITY }];
  for (const limits of bad) assert.throws(() => createArgs({ ...base("docker"), limits }, false), (e: unknown) => e instanceof InvalidSpecError, JSON.stringify(limits));
  assert.doesNotThrow(() => createArgs({ ...base("docker"), limits: { memory: "512m", pids: 64, cpus: 0.5 } }, false));
});

test("mirrorPath must be a bare git repository; git is never run on it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-mirror-"));
  try {
    const opts = (mirrorPath: string) => ({ projectId: "p1", slotId: "s1", mirrorPath, env: {}, allowlist: [], image: "img", bin: "/nonexistent-docker" });
    const code = async (path: string): Promise<string | undefined> => createSlot(opts(path)).then(() => undefined, (e: WorkspaceError) => e.code);
    await mkdir(join(dir, "plain"));
    assert.equal(await code(join(dir, "plain")), "INVALID_SPEC", "an empty directory");
    await mkdir(join(dir, "work/.git"), { recursive: true });
    assert.equal(await code(join(dir, "work")), "INVALID_SPEC", "a work tree");
    assert.equal(await code(join(dir, "missing")), "INVALID_SPEC");
    assert.equal(await code("relative/path"), "INVALID_SPEC");
    const half = join(dir, "half.git");
    await mkdir(join(half, "objects"), { recursive: true });
    await mkdir(join(half, "refs"));
    await writeFile(join(half, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(half, "config"), "[core]\n\tbare = false\n");
    assert.equal(await code(half), "INVALID_SPEC", "bare = false");
    await writeFile(join(half, "config"), "[core]\n\tbare = true\n");
    assert.equal(await code(half), "DOCKER_UNAVAILABLE", "a bare layout passes the check and reaches docker (which is absent here)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
