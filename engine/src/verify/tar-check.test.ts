import assert from "node:assert/strict";
import { test } from "node:test";
import { ExportRejectedError } from "./errors.ts";
import { checkTar } from "./tar-check.ts";
import { header, pax, tar } from "./tar-fixture.ts";
import type { Member } from "./tar-fixture.ts";

const LIMITS = { maxBytes: 1000, maxEntries: 20 };
const rejects = (members: readonly (Member | Buffer)[], re: RegExp, limits = LIMITS): void =>
  assert.throws(() => checkTar(tar(members), limits), (e: unknown) => e instanceof ExportRejectedError && e.code === "EXPORT_REJECTED" && re.test(e.message), re.source);

test("an ordinary tree passes and is counted", () => {
  const s = checkTar(tar([{ name: "a/", type: "5" }, { name: "a/x.txt", content: "hello" }, { name: "run", type: "2", link: "a/x.txt" }]), LIMITS);
  assert.deepEqual(s, { entries: 3, bytes: 5 });
});

test("a pax header gives the path of the next member and is checked like any path", () => {
  assert.equal(checkTar(tar([pax({ path: "very/long/but/fine.txt" }), { name: "short", content: "x" }]), LIMITS).entries, 1);
  rejects([pax({ path: "../escape" }), { name: "short", content: "x" }], /\.\./);
});

test("absolute paths, .. components and .git components are refused", () => {
  rejects([{ name: "/etc/passwd", content: "x" }], /absolute/);
  rejects([{ name: "a/../../x", content: "x" }], /\.\./);
  rejects([{ name: "../x", content: "x" }], /\.\./);
  rejects([{ name: ".git/config", content: "x" }], /\.git/);
  rejects([{ name: "sub/.GIT/hooks/post-checkout", content: "x" }], /\.git/);
  rejects([{ name: "a//b", content: "x" }], /empty/);
});

test("hard links, devices and FIFOs are refused", () => {
  rejects([{ name: "h", type: "1", link: "a" }], /not allowed/);
  rejects([{ name: "c", type: "3" }], /not allowed/);
  rejects([{ name: "b", type: "4" }], /not allowed/);
  rejects([{ name: "f", type: "6" }], /not allowed/);
});

test("a path below a symlink or a file, and a duplicate path, are refused", () => {
  rejects([{ name: "l", type: "2", link: "/" }, { name: "l/etc/passwd", content: "x" }], /below a link/);
  rejects([{ name: "f", content: "x" }, { name: "f/g", content: "x" }], /below a file/);
  rejects([{ name: "d", content: "x" }, { name: "d", content: "y" }], /duplicate/);
  rejects([{ name: "l", type: "2", link: "x" }, { name: "l/", type: "5" }], /duplicate/);
});

test("a symlink without a target is refused; any non-empty target is only data", () => {
  rejects([{ name: "l", type: "2", link: "" }], /symlink target/);
  assert.equal(checkTar(tar([{ name: "l", type: "2", link: "../../../../etc/passwd" }]), LIMITS).entries, 1);
});

test("size and entry limits hold, and a header that lies about its size does not escape them", () => {
  rejects([{ name: "big", content: "x".repeat(1001) }], /more than 1000 bytes/);
  rejects([{ name: "a", content: "x".repeat(600) }, { name: "b", content: "x".repeat(600) }], /more than 1000 bytes/);
  rejects(Array.from({ length: 21 }, (_, i) => ({ name: `f${i}`, content: "" })), /more than 20 entries/);
  rejects([{ name: "liar", content: "abc", size: 5000 }], /more than 1000 bytes|truncated/);
});

test("a corrupt header, a binary size field and a truncated stream are refused", () => {
  const good = tar([{ name: "a", content: "x" }]);
  const bad = Buffer.from(good);
  bad[0] = 0x62;
  assert.throws(() => checkTar(bad, LIMITS), ExportRejectedError);
  const binary = header({ name: "a" });
  binary[124] = 0x80;
  assert.throws(() => checkTar(Buffer.concat([binary, Buffer.alloc(1024)]), LIMITS), ExportRejectedError);
  assert.throws(() => checkTar(good.subarray(0, 700), LIMITS), ExportRejectedError);
});

test("directory names with a trailing slash are fine, and unknown pax keys are ignored", () => {
  assert.equal(checkTar(tar([pax({ comment: "abc", mtime: "1.5" }), { name: "dir/", type: "5" }]), LIMITS).entries, 1);
});
