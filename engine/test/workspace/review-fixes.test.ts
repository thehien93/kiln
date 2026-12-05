import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArgs, createSlot, destroySlot, proxyEnv } from "../../src/workspace/index.ts";
import type { WorkspaceError } from "../../src/workspace/index.ts";

// A docker that only logs and fails. Validation must come before any docker call, so the log stays empty.
async function setup(): Promise<{ dir: string; mirror: string; bin: string; calls: () => Promise<string[]> }> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-fixes-"));
  const mirror = join(dir, "m.git");
  await mkdir(join(mirror, "objects"), { recursive: true });
  await mkdir(join(mirror, "refs"));
  await writeFile(join(mirror, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(mirror, "config"), "[core]\n\tbare = true\n");
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh\necho "$@" >> ${dir}/log.txt\nexit 1\n`);
  await chmod(bin, 0o755);
  const calls = async (): Promise<string[]> => (await readFile(join(dir, "log.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { dir, mirror, bin, calls };
}

const base = (mirrorPath: string, bin: string) => ({ projectId: "p1", slotId: "s1", mirrorPath, env: {}, allowlist: [], image: "img", bin });

test("destroySlot with an invalid id returns a rejected promise and does not throw synchronously", async () => {
  let promise: Promise<void> | undefined;
  assert.doesNotThrow(() => { promise = destroySlot("Bad Project", "s1", { bin: "/nonexistent/docker" }); });
  await assert.rejects(promise!, (e: WorkspaceError) => e.code === "INVALID_SPEC");
  assert.doesNotThrow(() => { promise = destroySlot("p1", "../x", { bin: "/nonexistent/docker" }); });
  await assert.rejects(promise!, (e: WorkspaceError) => e.code === "INVALID_SPEC");
});

test("createSlot with an invalid id also returns a rejected promise", async () => {
  let promise: Promise<unknown> | undefined;
  assert.doesNotThrow(() => { promise = createSlot({ ...base("/x", "/nonexistent/docker"), slotId: "NO" }); });
  await assert.rejects(promise!, (e: WorkspaceError) => e.code === "INVALID_SPEC");
});

test("a bad limit is INVALID_SPEC before the claim: docker is never called", async () => {
  const t = await setup();
  try {
    for (const limits of [{ memory: "0" }, { memory: "unlimited" }, { pids: -1 }, { cpus: 0 }, { cpus: Number.NaN }]) {
      await assert.rejects(createSlot({ ...base(t.mirror, t.bin), limits }), (e: WorkspaceError) => e.code === "INVALID_SPEC", JSON.stringify(limits));
    }
    assert.deepEqual(await t.calls(), [], "no docker call may happen before limits are validated");
  } finally { await rm(t.dir, { recursive: true, force: true }); }
});

test("noProxy entries that are not host names are INVALID_SPEC before docker is called", async () => {
  const t = await setup();
  try {
    for (const bad of ["a,b", "app db", "x\ny", "", "-lead", "trail-", "a/b", "a;b", "*", "h:80", "a".repeat(254)]) {
      await assert.rejects(createSlot({ ...base(t.mirror, t.bin), noProxy: ["ok-app", bad] }), (e: WorkspaceError) => e.code === "INVALID_SPEC", JSON.stringify(bad));
    }
    assert.deepEqual(await t.calls(), []);
  } finally { await rm(t.dir, { recursive: true, force: true }); }
});

test("proxyEnv puts noProxy entries after localhost and 127.0.0.1, in upper and lower case", () => {
  const env = proxyEnv(["app", "db"]);
  assert.equal(env["NO_PROXY"], "localhost,127.0.0.1,app,db");
  assert.equal(env["no_proxy"], env["NO_PROXY"]);
  assert.equal(env["HTTPS_PROXY"], "http://proxy:3128");
  assert.equal(proxyEnv()["NO_PROXY"], "localhost,127.0.0.1");
});

test("a volume mount can name a subpath (used by the verify container); bad subpaths are INVALID_SPEC", () => {
  const spec = { name: "n", image: "i", labels: {}, network: "none" };
  const args = createArgs({ ...spec, mounts: [{ type: "volume", source: "v1", target: "/a/b", subpath: "b/c", readonly: true }] }, false);
  assert.ok(args.includes("type=volume,source=v1,target=/a/b,volume-subpath=b/c,readonly"));
  for (const subpath of ["", "/abs", "../x", "a/../b", "a//b", "a,b", "a\nb"]) {
    assert.throws(() => createArgs({ ...spec, mounts: [{ type: "volume", source: "v1", target: "/a", subpath }] }, false), (e: unknown) => (e as WorkspaceError).code === "INVALID_SPEC", subpath);
  }
  assert.throws(() => createArgs({ ...spec, mounts: [{ type: "bind", source: "/x", target: "/a", subpath: "b" }] }, false), (e: unknown) => (e as WorkspaceError).code === "INVALID_SPEC");
});
