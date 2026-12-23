import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ExportRejectedError, VerifyInfraError } from "./errors.ts";
import { exportTree } from "./export.ts";
import { INTEGRITY_LIMITS } from "./integrity.ts";
import { EXPORT_LISTING_BUDGET, LISTING_MAX_BYTES, listingBytes } from "./listing-budget.ts";
import { verifyHead } from "./run.ts";
import type { VerifyOptions } from "./run.ts";
import { checkTar } from "./tar-check.ts";
import { pax, tar } from "./test-tar.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture } from "./test-fixture.ts";
import { openSlot } from "../workspace/index.ts";

// L124: what the head's names can make the integrity listing grow to is checked at the export, before any container exists.
const BIG = { maxBytes: 1 << 30, maxEntries: 1_000_000 };
const long = (n: number): string => Array.from({ length: Math.ceil(n / 256) }, (_, i) => String(i % 10).repeat(255)).join("/").slice(0, n).replace(/\/$/, "a");
const files = (count: number, nameBytes: number): Buffer =>
  tar(Array.from({ length: count }, (_, i) => [pax({ path: `${long(nameBytes - 12)}/f${String(i).padStart(9, "0")}` }), { name: "x", content: "" }]).flat());

test("one shared constant: the integrity listing limit and the export budget derive from the same number", () => {
  assert.equal(INTEGRITY_LIMITS.maxOutputBytes, LISTING_MAX_BYTES);
  assert.equal(LISTING_MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(EXPORT_LISTING_BUDGET, (LISTING_MAX_BYTES / 4) * 3);
});

test("the estimate is never below what the helper prints for one entry (an E line with every field at its widest, and a T line)", () => {
  for (const bytes of [1, 2, 3, 100, 255, 4096]) {
    const b64 = "A".repeat(4 * Math.ceil(bytes / 3));
    const e = `E ${b64} f ${(0o7777).toString(8)} ${"9".repeat(15)} ${"9".repeat(15)}\n`;
    assert.ok(Buffer.byteLength(e) <= listingBytes(bytes), `E line of ${bytes} bytes`);
    const t = `T ${b64} ${"A".repeat(4 * Math.ceil(4096 / 3))}\n`;
    assert.ok(Buffer.byteLength(e) + Buffer.byteLength(t) <= listingBytes(bytes, 4096), `E and T line of ${bytes} bytes`);
  }
});

test("an exact boundary: a limit equal to the estimate passes, one byte less is refused, symlinks count their target and a second name", () => {
  const t = tar([pax({ path: long(3000) }), { name: "x", content: "" }, { name: "d/", type: "5" }, { name: "l", type: "2", link: "d" }]);
  const want = listingBytes(3000) + listingBytes(1) + listingBytes(1, 1);
  assert.equal(checkTar(t, { ...BIG, maxListingBytes: want }).entries, 3);
  assert.throws(() => checkTar(t, { ...BIG, maxListingBytes: want - 1 }), (e: unknown) => e instanceof ExportRejectedError && /integrity listing of more than/.test(e.message));
});

test("bytes, not characters: a path and a symlink target of 3-byte characters are counted by their UTF-8 length, to the byte", () => {
  const cjk = "日".repeat(80);
  assert.equal(cjk.length, 80);
  assert.equal(Buffer.byteLength(cjk), 240);
  const t = tar([pax({ path: `${cjk}/file` }), { name: "x", content: "" }, pax({ path: `${cjk}/link`, linkpath: `${cjk}/target` }), { name: "x", type: "2" }]);
  // an independent count: the bytes of "日…/file" and of "日…/link" and "日…/target" in UTF-8
  const want = listingBytes(Buffer.from(`${cjk}/file`).length) + listingBytes(Buffer.from(`${cjk}/link`).length, Buffer.from(`${cjk}/target`).length);
  assert.ok(want > listingBytes(`${cjk}/file`.length) + listingBytes(`${cjk}/link`.length, `${cjk}/target`.length) + 200, "the two counts differ by far, so only the byte count passes both limits below");
  assert.equal(checkTar(t, { ...BIG, maxListingBytes: want }).entries, 2);
  assert.throws(() => checkTar(t, { ...BIG, maxListingBytes: want - 1 }), (e: unknown) => e instanceof ExportRejectedError && /integrity listing of more than/.test(e.message));
  const onlyPath = tar([pax({ path: `${cjk}/file` }), { name: "x", content: "" }]);
  assert.throws(() => checkTar(onlyPath, { ...BIG, maxListingBytes: listingBytes(Buffer.byteLength(`${cjk}/file`)) - 1 }), ExportRejectedError, "a path alone, one byte under its byte count");
  const onlyTarget = tar([{ name: "l", type: "2", link: "a" }, pax({ path: "m", linkpath: `${cjk}/target` }), { name: "x", type: "2" }]);
  assert.throws(() => checkTar(onlyTarget, { ...BIG, maxListingBytes: listingBytes(1, 1) + listingBytes(1, Buffer.byteLength(`${cjk}/target`)) - 1 }), ExportRejectedError, "a target alone, one byte under its byte count");
  assert.equal(checkTar(onlyTarget, { ...BIG, maxListingBytes: listingBytes(1, 1) + listingBytes(1, Buffer.byteLength(`${cjk}/target`)) }).entries, 2);
});

test("the default budget: names just under 48 MiB of listing pass, one more entry is refused, and the tar is far under the 512 MiB stream cap", () => {
  const per = listingBytes(3000);
  const fit = Math.floor(EXPORT_LISTING_BUDGET / per);
  const ok = files(fit, 3000);
  assert.ok(ok.length < 512 * 1024 * 1024);
  assert.equal(checkTar(ok, BIG).entries, fit);
  assert.throws(() => checkTar(files(fit + 1, 3000), BIG), (e: unknown) => e instanceof ExportRejectedError && /integrity listing of more than 50331648 bytes/.test(e.message));
});

let fx: Fixture;
let dir: string;
const calls = async (): Promise<string[]> => (await readFile(join(dir, "calls.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean);
before(async () => {
  fx = await buildFixture();
  dir = fx.dir;
  await writeFile(join(dir, "docker-log"), `#!/bin/sh\necho "$@" >> ${dir}/calls.txt\nexit 1\n`);
  await chmod(join(dir, "docker-log"), 0o755);
});
after(async () => { await fx.cleanup(); });
const opts = (over: Partial<VerifyOptions>): VerifyOptions => ({
  slot: openSlot("p1", "s1", { bin: join(dir, "docker-log") }), project: fx.project, sha: fx.sha, image: "img:none",
  commands: { setupInstall: "true", verify: "scripts/verify" }, writablePaths: ["test-results"], ...over,
});

test("a head over the budget fails at stage export and no container was created; one byte under reaches docker", async () => {
  const sha = await fx.commit({ ["n".repeat(200)]: "x", ["m".repeat(200)]: "y" });
  const tarOfSha = (await exportTree(fx.project, sha)).tar;
  let lo = 0;
  let hi = 1 << 20;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    try { checkTar(tarOfSha, { ...BIG, maxListingBytes: mid }); hi = mid; } catch { lo = mid + 1; }
  }
  assert.ok(lo > 0 && lo < 1 << 20, `threshold ${lo}`);
  const over = await verifyHead(opts({ sha, export: { maxListingBytes: lo - 1 } }));
  assert.equal(over.outcome, "failed");
  assert.equal(over.stage, "export");
  assert.match(over.reason, /integrity listing of more than/);
  assert.deepEqual(await calls(), [], "the paid steps never started: not one docker call");
  await assert.rejects(verifyHead(opts({ sha, export: { maxListingBytes: lo } })), VerifyInfraError, "at the threshold the export passes and docker is reached (the fake one fails)");
  assert.notDeepEqual(await calls(), []);
});
