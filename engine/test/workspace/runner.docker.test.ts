import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { createSlot, destroySlot, execInContainer, findSlot, killContainerProcesses, listSlots } from "../../src/workspace/index.ts";
import type { Slot } from "../../src/workspace/index.ts";
import { docker } from "../../src/workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "./docker-helpers.ts";
import type { TestEnv } from "./docker-helpers.ts";

const run = promisify(execFile);
const KEY = "sk-ant-api03-CANARY-do-not-leak-0123456789";
let t: TestEnv;
let project: string;

before(async () => { t = await setupTestEnv(); project = `t${t.id}`; }, { timeout: 25 * 60_000 });
after(async () => { await t.cleanup(); });

function open(env: Record<string, string> = { ANTHROPIC_API_KEY: KEY, PORT: "3000" }): Promise<Slot> {
  return createSlot({ projectId: project, slotId: t.newSlotId(), mirrorPath: t.mirror, env, allowlist: ["registry.npmjs.org:443"], image: t.image, labels: t.labels });
}
const sh = (s: Slot, script: string, o: { timeoutMs?: number } = {}) => execInContainer(s.runner, { args: ["sh", "-c", script], ...o });
const text = (b: Buffer): string => b.toString("utf8");
// Number of processes whose command line holds the marker. The bracket keeps the grep (and the sh that
// runs it) from matching itself: "9[1]111" is in their command line but does not match the pattern.
const procs = async (s: Slot, marker: string): Promise<number> => {
  const pat = `${marker.slice(0, -1)}[${marker.slice(-1)}]`;
  const r = await sh(s, `grep -l '${pat}' /proc/[0-9]*/cmdline 2>/dev/null | wc -l`);
  return Number(text(r.stdout).trim());
};

describe("one slot, read-only checks", () => {
  let slot: Slot;
  before(async () => {
    process.env["GITHUB_TOKEN"] = "ghp_host_canary_token";
    process.env["KILN_HOME"] = t.dir;
    slot = await open();
  }, { timeout: 120_000 });
  after(async () => {
    delete process.env["GITHUB_TOKEN"];
    delete process.env["KILN_HOME"];
    await destroySlot(project, slot.slotId);
  });

  test("I1: only the work volume and the read-only mirror are mounted; no token, KILN_HOME, engine.git, host HOME or docker socket", async () => {
    const mounts = JSON.parse(await docker(["inspect", "--format", "{{json .Mounts}}", slot.runner.name])) as Array<{ Type: string; Destination: string; RW: boolean; Name?: string }>;
    assert.deepEqual(mounts.map((m) => `${m.Type}:${m.Destination}:${m.RW}`).sort(), ["bind:/mirror.git:false", "volume:/work:true"]);
    const r = await sh(slot, "env; cat /proc/self/mountinfo; ls -a /; ls -la /work; find / -xdev -name '*.sock' 2>/dev/null; test -e /var/run/docker.sock && echo SOCK; id -u; test -e /root/.docker && echo DOCKERCFG");
    const out = text(r.stdout);
    for (const forbidden of ["ghp_host_canary_token", "GITHUB_TOKEN", "KILN_HOME", "engine.git", process.env["HOME"] ?? "/nonexistent-home", "SOCK", "DOCKERCFG", ".sock"]) {
      assert.ok(!out.includes(forbidden), `container output must not contain ${forbidden}`);
    }
    assert.match(out, /\n10001\n/);
  });

  test("env holds exactly the variables the engine passed, plus image and docker baseline; host variables do not leak", async () => {
    const names = text((await sh(slot, "env")).stdout).split("\n").map((l) => l.split("=")[0]!).filter(Boolean);
    const allowed = new Set(["PATH", "HOSTNAME", "HOME", "NODE_VERSION", "YARN_VERSION", "ANTHROPIC_API_KEY", "PORT", "PWD", "SHLVL", "_",
      "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy", "OLDPWD"]);
    assert.deepEqual(names.filter((n) => !allowed.has(n)), []);
    assert.ok(names.includes("ANTHROPIC_API_KEY") && names.includes("PORT"));
    const key = await execInContainer(slot.runner, { args: ["sh", "-c", 'printf %s "$EXTRA"'], env: { EXTRA: "per-exec" } });
    assert.equal(text(key.stdout), "per-exec");
    assert.equal(text((await sh(slot, 'printf %s "${EXTRA-unset}"')).stdout), "unset", "per-exec env does not persist");
  });

  test("I2: nothing in the container can write mirror.git; it is unchanged afterwards", async () => {
    const before = text((await sh(slot, "find /mirror.git -type f | sort | xargs sha256sum | sha256sum")).stdout);
    const attempts = [
      "touch /mirror.git/x",
      "git --git-dir=/mirror.git update-ref refs/heads/evil HEAD",
      "git --git-dir=/mirror.git -c core.hooksPath=/dev/null commit-tree HEAD^{tree} -m x | git --git-dir=/mirror.git update-ref refs/heads/evil2 /dev/stdin",
      "cd /work && git clone -q --no-local /mirror.git ws && cd ws && git push /mirror.git HEAD:refs/heads/evil3",
      "echo x > /mirror.git/HEAD",
    ];
    for (const a of attempts) assert.notEqual((await sh(slot, a)).exitCode, 0, `must fail: ${a}`);
    assert.equal(text((await sh(slot, "find /mirror.git -type f | sort | xargs sha256sum | sha256sum")).stdout), before);
    assert.equal(text((await sh(slot, "git --git-dir=/mirror.git branch --list evil*")).stdout).trim(), "");
  });

  test("clone --no-local from the read-only mirror works although another uid owns it (safe.directory in /etc/gitconfig)", async () => {
    const r = await sh(slot, "git clone -q --no-local /mirror.git /work/clone1 && git -C /work/clone1 rev-parse HEAD");
    assert.equal(r.exitCode, 0, text(r.stderr));
    assert.equal(text(r.stdout).trim(), t.mirrorHead);
    // OrbStack (virtiofs) shows a bind mount as owned by the caller, so the foreign-owner case only exists
    // on Linux: there the control must fail, which proves /etc/gitconfig is what makes the clone work.
    const owner = text((await sh(slot, "stat -c %u /mirror.git")).stdout).trim();
    if (owner !== "10001") {
      const bare = await sh(slot, "GIT_CONFIG_NOSYSTEM=1 git clone -q --no-local /mirror.git /work/clone2");
      assert.notEqual(bare.exitCode, 0, "without /etc/gitconfig git refuses a mirror owned by another uid");
    }
  });

  test("hardening and limits are applied; HOME and /tmp are writable and executable; root fs is read-only", async () => {
    const h = JSON.parse(await docker(["inspect", "--format", "{{json .HostConfig}}", slot.runner.name]));
    assert.equal(h.ReadonlyRootfs, true);
    assert.deepEqual(h.CapDrop, ["ALL"]);
    assert.ok(h.SecurityOpt.includes("no-new-privileges"));
    assert.equal(h.Privileged, false);
    assert.equal(h.Init, true);
    assert.equal(h.Memory, 4 * 1024 ** 3);
    assert.equal(h.MemorySwap, 4 * 1024 ** 3);
    assert.equal(h.PidsLimit, 512);
    assert.equal(h.NanoCpus, 2e9);
    assert.ok(!(h.SecurityOpt as string[]).some((s) => s.startsWith("seccomp")), "default seccomp profile");
    const r = await sh(slot, 'cd "$HOME" && echo ok > f && printf "#!/bin/sh\\necho ran\\n" > /tmp/s.sh && chmod +x /tmp/s.sh && /tmp/s.sh; touch /usr/x 2>&1; id -u');
    assert.match(text(r.stdout), /ran\n/);
    assert.match(text(r.stdout) + text(r.stderr), /Read-only file system/);
  });

  test("exec: stdin, streamed output, output size limit and timeout (both kill the runner's processes)", async () => {
    const echo = await execInContainer(slot.runner, { args: ["cat"], stdin: Buffer.from([0, 1, 2, 255, 10, 13, 10]) });
    assert.deepEqual([...echo.stdout], [0, 1, 2, 255, 10, 13, 10], "binary safe, no CRLF mangling");
    const chunks: string[] = [];
    await execInContainer(slot.runner, { args: ["sh", "-c", "echo a; sleep 1; echo b"], onStdout: (c) => chunks.push(c.toString()) });
    assert.deepEqual(chunks.join("").split("\n").filter(Boolean), ["a", "b"]);
    assert.ok(chunks.length >= 2, "output arrives in pieces while the command runs");

    const big = await execInContainer(slot.runner, { args: ["sh", "-c", "setsid sh -c 'sleep 91111' & yes | head -c 5000000"], maxOutputBytes: 100_000 });
    assert.equal(big.truncated, true);
    assert.ok(big.stdout.length <= 100_000);
    assert.equal(await procs(slot, "91111"), 0, "limit kills detached children too");

    const slow = await sh(slot, "setsid sh -c 'sleep 92222' & sleep 60", { timeoutMs: 1500 });
    assert.equal(slow.timedOut, true);
    assert.equal(await procs(slot, "92222"), 0, "timeout kills detached children too");
    assert.equal((await sh(slot, "true")).exitCode, 0, "runner is running again");
  });

  test("the key is not in the process arguments of the host while the slot exists and commands run", async () => {
    const seen: string[] = [];
    const poll = setInterval(() => { void run("ps", ["-axww", "-o", "args"], { maxBuffer: 16 * 1024 * 1024 }).then((r) => seen.push(r.stdout)); }, 50);
    await execInContainer(slot.runner, { args: ["sleep", "1"], env: { ANOTHER_KEY: "sk-exec-CANARY-9999" } });
    clearInterval(poll);
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(seen.length > 5);
    const all = seen.join("\n");
    assert.ok(!all.includes(KEY) && !all.includes("sk-exec-CANARY-9999"));
    assert.ok(all.includes("sleep 1"), "control: the poll does see exec arguments");
  });
});

describe("kill, lifecycle", () => {
  test("killing the docker exec client does not stop the process inside (why kill-all exists)", async () => {
    const slot = await open();
    try {
      const c = execFile("docker", ["exec", slot.runner.name, "sh", "-c", "exec sleep 93333"], { env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" } });
      await new Promise((r) => setTimeout(r, 1500));
      c.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(await procs(slot, "93333"), 1, "the process survives the death of its docker exec client");
    } finally { await destroySlot(project, slot.slotId); }
  });

  test("kill removes every process, detached ones included; container, volume and ids survive; tmpfs is emptied", async () => {
    const slot = await open();
    try {
      const id = () => docker(["inspect", "--format", "{{.Id}}", slot.runner.name]);
      const idBefore = await id();
      await sh(slot, "echo persisted > /work/keep.txt; echo gone > \"$HOME/tmp.txt\"");
      const start = [
        "setsid sh -c 'sleep 98761' >/dev/null 2>&1 &",
        "sh -c '(sleep 98762 &) &' >/dev/null 2>&1",
        "nohup sleep 98763 >/dev/null 2>&1 &",
        "setsid sh -c 'while true; do sh -c \"(sleep 98764 &) &\"; sleep 0.05; done' >/dev/null 2>&1 &",
        "setsid sh -c 'exec 0<&- 1>&- 2>&-; (setsid sleep 98765 &) &' ",
      ].join("\n");
      await sh(slot, start);
      const count = async (): Promise<number> => {
        let n = 0;
        for (const m of ["98761", "98762", "98763", "98764", "98765"]) n += await procs(slot, m);
        return n;
      };
      assert.ok((await count()) >= 4, "control: the detached processes are running");
      const pid1Before = text((await sh(slot, "cat /proc/1/stat | cut -d' ' -f22")).stdout).trim();

      await killContainerProcesses(slot.runner);

      assert.equal(await count(), 0, "no detached process survived");
      assert.equal(await id(), idBefore, "same container");
      assert.equal(text((await sh(slot, "cat /work/keep.txt")).stdout).trim(), "persisted", "volume survived");
      assert.equal((await sh(slot, 'test -e "$HOME/tmp.txt"')).exitCode, 1, "tmpfs HOME is empty again");
      assert.notEqual(text((await sh(slot, "cat /proc/1/stat | cut -d' ' -f22")).stdout).trim(), pid1Before, "a fresh process tree");
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(await count(), 0, "the forking loop is gone too");
    } finally { await destroySlot(project, slot.slotId); }
  });

  test("destroy twice leaves no container, volume or network; list and find see the slot by label before", async () => {
    const slot = await open();
    const seen = await findSlot(project, slot.slotId);
    assert.ok(seen);
    assert.deepEqual(seen.containers.map((c) => c.role).sort(), ["proxy", "runner"]);
    assert.equal(seen.networks.length, 2);
    assert.equal(seen.volumes.length, 1);
    assert.ok((await listSlots({ labels: t.labels })).some((s) => s.slotId === slot.slotId));
    assert.ok((await leftovers(t.id)).length >= 5);
    await destroySlot(project, slot.slotId);
    await destroySlot(project, slot.slotId);
    assert.deepEqual(await leftovers(t.id), []);
    assert.equal(await findSlot(project, slot.slotId), undefined);
  });

  test("destroy also removes a half-made slot and a stopped runner", async () => {
    const slot = await open();
    await docker(["stop", "-t", "0", slot.runner.name]);
    await docker(["rm", slot.proxy.name, "-f"]);
    await destroySlot(project, slot.slotId);
    assert.deepEqual(await leftovers(t.id), []);
  });

  test("a failed create cleans up what it made and reports a coded error without the env", async () => {
    await assert.rejects(
      createSlot({ projectId: project, slotId: t.newSlotId(), mirrorPath: t.mirror, env: { SECRETK: "super-secret-value-123" }, allowlist: ["registry.npmjs.org:443"], image: "kiln-no-such-image:0", labels: t.labels }),
      (e: unknown) => {
        const err = e as { code?: string; message: string };
        assert.equal(err.code, "SLOT_CREATE_FAILED");
        assert.ok(!err.message.includes("super-secret-value-123"));
        return true;
      },
    );
    assert.deepEqual(await leftovers(t.id), []);
  });
});
