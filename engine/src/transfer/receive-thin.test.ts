import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { deflateSync } from "node:zlib";
import { runGit } from "../git/index.ts";
import { cleanup } from "../git/test-helpers.ts";
import { TransferError, receiveBundle } from "./index.ts";
import { REF, commitIn, makeFixture, snapshot, workRepo } from "./test-fixtures.ts";
import type { Fixture } from "./test-fixtures.ts";

// Hand-built thin pack. `index-pack --fix-thin` appends the missing delta base to the pack, so the base shows
// up in the pack index although the bundle did not carry it. That object must not count as the bundle's own.
let f: Fixture;
let foreign: Buffer;
before(async () => {
  f = await makeFixture();
  foreign = Buffer.from(Array.from({ length: 400 }, (_, i) => `line ${i} of another task's file`).join("\n") + "\n");
  const work = await workRepo(f, "other");
  const other = await commitIn(work, "x.txt", foreign, "other task");
  await runGit(["fetch", "--quiet", "--", work, `${other}:refs/heads/kiln/other`], { gitDir: f.project.engineGit });
});
after(async () => { await cleanup(f.dir); });

const sha1 = (b: Buffer): Buffer => createHash("sha1").update(b).digest();
const oid = (type: string, data: Buffer): Buffer => sha1(Buffer.concat([Buffer.from(`${type} ${data.length}\0`), data]));

function varint(n: number): Buffer {
  const o: number[] = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n) b |= 0x80; o.push(b); } while (n);
  return Buffer.from(o);
}
function objHeader(type: number, size: number): Buffer {
  const o: number[] = [];
  let b = (type << 4) | (size & 15);
  size = Math.floor(size / 16);
  while (size) { o.push(b | 0x80); b = size & 0x7f; size = Math.floor(size / 128); }
  o.push(b);
  return Buffer.from(o);
}
function copyAll(size: number): Buffer {
  const bytes: number[] = [];
  let cmd = 0x80;
  for (let i = 0; i < 3; i++) { const v = (size >> (8 * i)) & 0xff; if (v) { cmd |= 0x10 << i; bytes.push(v); } }
  return Buffer.from([cmd, ...bytes]);
}
const tree = (entries: Array<[string, Buffer]>): Buffer =>
  Buffer.concat(entries.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0]))).map(([n, id]) => Buffer.concat([Buffer.from(`100644 ${n}\0`), id])));
const commit = (treeId: string): Buffer =>
  Buffer.from(`tree ${treeId}\nparent ${f.base}\nauthor a <a@x.invalid> 0 +0000\ncommitter a <a@x.invalid> 0 +0000\n\nthin\n`);

/** A bundle with commit, tree and a blob Y sent as a delta against the foreign blob F, which the pack does not carry. */
async function thinBundle(name: string, treeNames: string[]): Promise<string> {
  const F = oid("blob", foreign);
  const Y = Buffer.concat([foreign, Buffer.from("extra\n")]);
  const ops = Buffer.concat([copyAll(foreign.length), Buffer.from([6]), Buffer.from("extra\n")]);
  const deltaData = Buffer.concat([varint(foreign.length), varint(Y.length), ops]);
  const ids: Record<string, Buffer> = { "x.txt": F, "y.txt": oid("blob", Y) };
  const t = tree(treeNames.map((n) => [n, ids[n]!]));
  const c = commit(oid("tree", t).toString("hex"));
  const parts: Buffer[] = [Buffer.from("PACK"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 3])];
  for (const [type, data] of [[1, c], [2, t]] as const) parts.push(objHeader(type, data.length), deflateSync(data));
  parts.push(objHeader(7, deltaData.length), F, deflateSync(deltaData));
  const body = Buffer.concat(parts);
  const other = (await runGit(["rev-parse", "refs/heads/kiln/other"], { gitDir: f.project.engineGit })).stdout.toString().trim();
  const header = `# v2 git bundle\n-${f.base} x\n-${other} x\n${oid("commit", c).toString("hex")} ${REF}\n\n`;
  const file = join(f.dir, name);
  await writeFile(file, Buffer.concat([Buffer.from(header), body, sha1(body)]));
  return file;
}

const recv = (file: string) =>
  receiveBundle(f.project, file, { ref: REF, assignedSha: f.base, destRef: "refs/kiln/incoming/thin", expectedOldSha: null, tmpDir: join(f.dir, "private") });

test("a thin pack whose tree names a foreign blob that only --fix-thin added is rejected", async () => {
  const file = await thinBundle("thin-foreign.bundle", ["x.txt", "y.txt"]);
  const before = await snapshot(f);
  const err = await recv(file).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof TransferError, String(err));
  assert.equal(err.code, "BUNDLE_OBJECTS_INVALID");
  assert.match(err.message, /not in the bundle's pack/);
  assert.equal(await snapshot(f), before);
});

test("control: the same thin pack is accepted when the tree names only the blob it carries", async () => {
  const got = await recv(await thinBundle("thin-ok.bundle", ["y.txt"]));
  assert.equal(got.commits.length, 1);
  await runGit(["update-ref", "-d", "refs/kiln/incoming/thin"], { gitDir: f.project.engineGit });
});
