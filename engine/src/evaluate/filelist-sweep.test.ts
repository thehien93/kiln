import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileListPrefix, sweepFileListDirs } from "./filelist-sweep.ts";

const uid = process.getuid?.() ?? 0;
const DEAD = 2_000_000_001;
const LIVE = 2_000_000_002;
function root(): string {
  return mkdtempSync(join(tmpdir(), "kiln-sweep-test-"));
}
const mk = (r: string, name: string): string => {
  const d = join(r, name);
  mkdirSync(d);
  writeFileSync(join(d, "files.txt"), "a\n");
  return d;
};
const alive = (pid: number): boolean => pid === LIVE;

test("the prefix names the owner and the process, so the sweep can tell whose it is", () => {
  assert.match(`${fileListPrefix()}abcdef`, new RegExp(`^kiln-filelist-${uid}-${process.pid}-abcdef$`));
});

test("a left-over of a dead engine is removed", async () => {
  const r = root();
  const d = mk(r, `kiln-filelist-${uid}-${DEAD}-abc123`);
  const out = await sweepFileListDirs({ root: r, alive });
  assert.deepEqual(out.removed, [d]);
  assert.equal(existsSync(d), false);
});

test("a symbolic link with the right name is not followed and not removed; what it points to stays", async () => {
  const r = root();
  const target = mk(r, "precious");
  const link = join(r, `kiln-filelist-${uid}-${DEAD}-abc123`);
  symlinkSync(target, link);
  const out = await sweepFileListDirs({ root: r, alive });
  assert.deepEqual(out.removed, []);
  assert.equal(out.kept.length, 1);
  assert.equal(existsSync(join(target, "files.txt")), true);
  assert.equal(existsSync(link), true);
});

test("the folder of a live engine process stays, and so does the folder of this process", async () => {
  const r = root();
  const live = mk(r, `kiln-filelist-${uid}-${LIVE}-abc123`);
  const own = mk(r, `kiln-filelist-${uid}-${process.pid}-abc123`);
  const out = await sweepFileListDirs({ root: r, alive });
  assert.deepEqual(out.removed, []);
  assert.equal(existsSync(live) && existsSync(own), true);
});

test("a folder of another user, and names that do not match the pattern, stay", async () => {
  const r = root();
  const other = mk(r, `kiln-filelist-${uid + 1}-${DEAD}-abc123`);
  const odd = [mk(r, "kiln-filelist-"), mk(r, `kiln-filelist-${uid}-${DEAD}-abc12`), mk(r, `kiln-filelist-${uid}-${DEAD}-abc123-x`), mk(r, "other")];
  const out = await sweepFileListDirs({ root: r, alive });
  assert.deepEqual(out.removed, []);
  for (const d of [other, ...odd]) assert.equal(existsSync(d), true, d);
});

test("a removal that fails is reported, and the others still go", async () => {
  const r = root();
  const bad = mk(r, `kiln-filelist-${uid}-${DEAD}-aaaaaa`);
  const good = mk(r, `kiln-filelist-${uid}-${DEAD}-bbbbbb`);
  const out = await sweepFileListDirs({ root: r, alive, remove: async (dir) => { if (dir === bad) throw new Error("EBUSY: in use"); const { rm } = await import("node:fs/promises"); await rm(dir, { recursive: true, force: true }); } });
  assert.deepEqual(out.removed, [good]);
  assert.equal(out.failed.length, 1);
  assert.equal(out.failed[0]!.dir, bad);
  assert.match(out.failed[0]!.error, /EBUSY/);
});
