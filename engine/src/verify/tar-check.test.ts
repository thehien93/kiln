import assert from "node:assert/strict";
import { test } from "node:test";
import { ExportRejectedError } from "./errors.ts";
import { checkTar, tarFailureIsContent } from "./tar-check.ts";
import { header, pax, tar } from "./test-tar.ts";
import type { Member } from "./test-tar.ts";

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

test("a path component over 255 bytes is refused (it cannot be created), also in bytes not characters", () => {
  rejects([pax({ path: `dir/${"a".repeat(256)}` }), { name: "x", content: "" }], /longer than 255/);
  rejects([pax({ path: `${"é".repeat(128)}` }), { name: "x", content: "" }], /longer than 255/);
  assert.equal(checkTar(tar([pax({ path: `dir/${"a".repeat(255)}` }), { name: "x", content: "" }]), LIMITS).entries, 1);
});

test("a pax size overrides the header size: it is counted, limited and checked against the stream", () => {
  const sized = (size: number, content: string): Buffer => tar([pax({ size: String(size) }), { name: "f", content, size: 0 }]);
  assert.deepEqual(checkTar(sized(5, "hello"), LIMITS), { entries: 1, bytes: 5 });
  assert.throws(() => checkTar(sized(2000, "x"), LIMITS), /more than 1000 bytes/);
  assert.throws(() => checkTar(sized(50_000, "x"), { ...LIMITS, maxBytes: 100_000 }), /truncated/);
  assert.throws(() => checkTar(tar([pax({ size: "12x" }), { name: "f", content: "" }]), LIMITS), /bad pax size/);
});

test("tar failures: only tar's own complaint about a member is the head's fault", () => {
  assert.equal(tarFailureIsContent(2, "tar: a/b: Cannot open: File name too long\ntar: Exiting with failure status due to previous errors\n"), true);
  for (const [code, text] of [[2, "tar: x: Cannot write: No space left on device\n"], [2, "tar: x: Cannot write: Input/output error\n"], [2, "tar: x: Cannot open: Disk quota exceeded\n"],
    [137, "tar: a: Cannot open\n"], [126, "OCI runtime exec failed\n"], [2, ""], [null, "tar: a: Cannot open\n"], [1, "tar: a: file changed\n"]] as const) {
    assert.equal(tarFailureIsContent(code, text), false, `${code} ${text}`);
  }
});
