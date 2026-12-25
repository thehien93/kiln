import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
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
