import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { snapshotDossier, snapshotDossierAsync } from "./index.ts";
import { makeDossier } from "./fixtures.ts";

test("the asynchronous snapshot is the synchronous one, link and big file included", async () => {
  const { dossier: d } = makeDossier();
  mkdirSync(join(d.root, "evidence"), { recursive: true });
  writeFileSync(join(d.root, "evidence", "small"), "x");
  writeFileSync(join(d.root, "evidence", "big"), Buffer.alloc(2 * 1024 * 1024, 7));
  symlinkSync("/etc/hosts", join(d.root, "evidence", "link"));
  const a = await snapshotDossierAsync(d);
  const b = snapshotDossier(d);
  assert.deepEqual(a, b);
  assert.match(a.files["evidence/big"]!, /^big:2097152:/, "the input did its work: the big file is listed by size, not read");
  assert.equal(a.files["evidence/link"], "symlink:/etc/hosts");
});

test("the bytes one snapshot reads are bounded, in both forms: over the bound it is refused (too_large), never cut", async () => {
  const { dossier: d } = makeDossier();
  mkdirSync(join(d.root, "evidence"), { recursive: true });
  for (let i = 0; i < 4; i++) writeFileSync(join(d.root, "evidence", `f${i}`), Buffer.alloc(600 * 1024, i));
  const limits = { maxEntries: 5000, hashBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 };
  assert.equal(snapshotDossier(d, { ...limits, totalBytes: 3 * 1024 * 1024 }).files["evidence/f3"]?.startsWith("file:"), true, "at 2.4 MiB and a bound of 3 MiB it is read");
  await assert.rejects(snapshotDossierAsync(d, limits), (e: unknown) => (e as { code?: string }).code === "too_large");
  assert.throws(() => snapshotDossier(d, limits), (e: unknown) => (e as { code?: string }).code === "too_large");
});

test("the event loop turns between two files of a large dossier", async () => {
  const { dossier: d } = makeDossier();
  mkdirSync(join(d.root, "evidence"), { recursive: true });
  for (let i = 0; i < 50; i++) writeFileSync(join(d.root, "evidence", `f${i}`), Buffer.alloc(300 * 1024, i));
  let ticks = 0;
  let on = true;
  const spin = (): void => { ticks++; if (on) setImmediate(spin); };
  setImmediate(spin);
  await snapshotDossierAsync(d);
  on = false;
  assert.equal(ticks >= 50, true, `${ticks} turns for 50 files`);
});

test("a torn snapshot (a file removed while the walk is still going) is an error, never a snapshot without it: the caller sees a difference", async () => {
  const { dossier: d } = makeDossier();
  mkdirSync(join(d.root, "evidence"), { recursive: true });
  const name = (i: number): string => join(d.root, "evidence", `f${String(i).padStart(3, "0")}`);
  for (let i = 0; i < 300; i++) writeFileSync(name(i), Buffer.alloc(512 * 1024, i));
  const t0 = Date.now();
  await snapshotDossierAsync(d);
  const whole = Date.now() - t0;
  assert.equal(whole >= 100, true, `the input did the work: reading all of it takes ${whole} ms`);
  setTimeout(() => unlinkSync(name(299)), Math.round(whole * 0.3)); // the names are listed within a few ms; the walk reaches the last file much later
  await assert.rejects(snapshotDossierAsync(d), (e: unknown) => (e as { code?: string }).code === "io");
});

test("the timer of a renewal fires while a big dossier is hashed; with the synchronous read it cannot", async () => {
  const { dossier: d } = makeDossier();
  mkdirSync(join(d.root, "evidence"), { recursive: true });
  for (let i = 0; i < 60; i++) writeFileSync(join(d.root, "evidence", `f${i}`), Buffer.alloc(1024 * 1024, i));
  const fires = async (read: () => Promise<unknown>): Promise<{ fired: number; ms: number }> => {
    let fired = 0;
    const timer = setInterval(() => { fired++; }, 2);
    const t0 = Date.now();
    await read();
    const ms = Date.now() - t0;
    clearInterval(timer);
    return { fired, ms };
  };
  const sync = await fires(async () => snapshotDossier(d));
  const async_ = await fires(() => snapshotDossierAsync(d));
  assert.equal(sync.ms >= 10, true, `the input did the work: the read took ${sync.ms} ms, longer than five timer periods`);
  assert.equal(sync.fired, 0, "the synchronous read never lets the timer run");
  assert.equal(async_.fired >= 3, true, `the timer fired ${async_.fired} times during the asynchronous read`);
});
