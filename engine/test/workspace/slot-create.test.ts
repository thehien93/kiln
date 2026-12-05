import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSlot } from "../../src/workspace/index.ts";
import type { WorkspaceError } from "../../src/workspace/index.ts";

// A fake docker that logs every call. `claim` decides what the slot's claim network does.
async function fake(dir: string, claim: "free" | "ours" | "foreign", inspectRunning: string): Promise<string> {
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh
D=${dir}
echo "$@" >> "$D/log.txt"
case "$1" in
  network)
    case "$2" in
      create) ${claim === "free" ? 'echo "net-$(grep -c "^network create" "$D/log.txt")"' : "echo 'Error: network with name taken already exists' >&2; exit 1"};;
      inspect) ${claim === "free" ? "exit 1" : claim === "ours" ? 'echo "p1.s1"' : 'echo ""'};;
    esac;;
  volume) case "$2" in create) echo vol;; inspect) exit 1;; esac;;
  container) exit 1;;
  create) echo "cid-$(grep -c '^create' "$D/log.txt")";;
  logs) echo listening;;
  inspect) echo ${inspectRunning};;
esac
exit 0
`);
  await chmod(bin, 0o755);
  return bin;
}

async function setup(): Promise<{ dir: string; mirror: string }> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-slot-"));
  const mirror = join(dir, "m.git");
  await mkdir(join(mirror, "objects"), { recursive: true });
  await mkdir(join(mirror, "refs"));
  await writeFile(join(mirror, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(mirror, "config"), "[core]\n\tbare = true\n");
  return { dir, mirror };
}

const opts = (bin: string, mirrorPath: string) => ({ projectId: "p1", slotId: "s1", mirrorPath, env: {}, allowlist: [], image: "img", bin });
const logOf = async (dir: string): Promise<string[]> => (await readFile(join(dir, "log.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean);

test("a slot whose network already exists throws SLOT_EXISTS and touches nothing (no rm, no create beyond the claim)", async () => {
  const { dir, mirror } = await setup();
  try {
    const bin = await fake(dir, "ours", "true");
    await assert.rejects(createSlot(opts(bin, mirror)), (e: WorkspaceError) => e.code === "SLOT_EXISTS");
    const log = await logOf(dir);
    assert.ok(!log.some((l) => /^(rm|network rm|volume rm|volume create|create|start)/.test(l)), log.join("\n"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a network with the slot's name but not its labels is SLOT_NAME_CONFLICT and is never removed", async () => {
  const { dir, mirror } = await setup();
  try {
    const bin = await fake(dir, "foreign", "true");
    await assert.rejects(createSlot(opts(bin, mirror)), (e: WorkspaceError) => e.code === "SLOT_NAME_CONFLICT");
    assert.ok(!(await logOf(dir)).some((l) => /(^| )rm( |$)/.test(l)));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a part that is gone or stopped before create returns fails it, and cleanup removes exactly the ids this call made", async () => {
  const { dir, mirror } = await setup();
  try {
    const bin = await fake(dir, "free", "false");
    await assert.rejects(createSlot(opts(bin, mirror)), (e: WorkspaceError) => e.code === "SLOT_CREATE_FAILED" && /gone or stopped/.test(e.message));
    const log = await logOf(dir);
    for (const want of ["rm -f --volumes cid-1", "rm -f --volumes cid-2", "network rm net-1", "network rm net-2", "volume rm --force kiln.p1.s1.work"]) {
      assert.ok(log.includes(want), `missing: ${want}\n${log.join("\n")}`);
    }
    assert.ok(!log.some((l) => /^ps |network ls|volume ls/.test(l)), "cleanup is by id, not by a label sweep");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
