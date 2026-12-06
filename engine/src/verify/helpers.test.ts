import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { VERIFY_IMAGE_DIR } from "./image.ts";
import { MAX_EVIDENCE_BYTES, parseEvidence } from "./evidence.ts";

// The two helpers run inside the verify image; they are plain node scripts, so their logic is tested here without Docker.
const PREPARE = join(VERIFY_IMAGE_DIR, "kiln-prepare.mjs");
const READER = join(VERIFY_IMAGE_DIR, "kiln-read-evidence.mjs");
let dir: string;
before(() => { dir = mkdtempSync(join(tmpdir(), "kiln-helpers-")); });
after(() => { spawnSync("chmod", ["-R", "u+rwx", dir]); spawnSync("rm", ["-rf", dir]); });

const read = (d: string, max = 1000): { status: number | null; out: string } => {
  const r = spawnSync(process.execPath, [READER, d, "verify.json", String(max)], { encoding: "utf8", timeout: 10_000 });
  assert.ok(r.error === undefined, "the reader must not hang");
  return { status: r.status, out: r.stdout };
};
const fresh = (name: string): string => { const d = join(dir, name); mkdirSync(d); return d; };

test("reader: a regular file is printed; missing, symlink, directory, FIFO, too large each have their own exit code and never hang", () => {
  const ok = fresh("ok");
  writeFileSync(join(ok, "verify.json"), '{"passed":true}');
  assert.deepEqual(read(ok), { status: 0, out: '{"passed":true}' });
  assert.equal(read(fresh("missing")).status, 10);
  const link = fresh("link");
  writeFileSync(join(link, "target"), "SECRET-HOST-DATA");
  symlinkSync(join(link, "target"), join(link, "verify.json"));
  assert.deepEqual(read(link), { status: 11, out: "" });
  const sub = fresh("dir");
  mkdirSync(join(sub, "verify.json"));
  assert.deepEqual(read(sub), { status: 11, out: "" });
  const fifo = fresh("fifo");
  execFileSync("mkfifo", [join(fifo, "verify.json")]);
  assert.deepEqual(read(fifo), { status: 11, out: "" });
  const big = fresh("big");
  writeFileSync(join(big, "verify.json"), "x".repeat(1001));
  assert.deepEqual(read(big), { status: 12, out: "" });
  const sparse = fresh("sparse");
  writeFileSync(join(sparse, "verify.json"), "");
  truncateSync(join(sparse, "verify.json"), 5 * 1024 * 1024 * 1024);
  assert.deepEqual(read(sparse), { status: 12, out: "" });
  const dev = fresh("dev");
  symlinkSync("/dev/zero", join(dev, "verify.json"));
  assert.equal(read(dev).status, 11);
});

test("reader: a name with a slash or bad arguments are refused", () => {
  assert.equal(spawnSync(process.execPath, [READER, dir, "../x", "10"]).status, 2);
  assert.equal(spawnSync(process.execPath, [READER, dir, "verify.json", "0"]).status, 2);
});

test("prepare: empties each writable path, creates it, and replaces a symlink or file on the way by a directory", () => {
  const root = fresh("prep");
  mkdirSync(join(root, "test-results"));
  writeFileSync(join(root, "test-results", "old.txt"), "stale");
  mkdirSync(join(root, "coverage", "deep"), { recursive: true });
  const outside = fresh("outside");
  writeFileSync(join(outside, "keep.txt"), "must survive");
  symlinkSync(outside, join(root, "node_modules"));
  symlinkSync(outside, join(root, "cachelink"));
  writeFileSync(join(root, "afile"), "x");
  const r = spawnSync(process.execPath, [PREPARE, root, "test-results", "coverage", "node_modules/.cache", "cachelink", "afile/inner"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(join(root, "test-results")), []);
  assert.deepEqual(readdirSync(join(root, "coverage")), []);
  assert.ok(lstatSync(join(root, "node_modules")).isDirectory() && !lstatSync(join(root, "node_modules")).isSymbolicLink());
  assert.ok(lstatSync(join(root, "node_modules", ".cache")).isDirectory());
  assert.ok(lstatSync(join(root, "cachelink")).isDirectory() && !lstatSync(join(root, "cachelink")).isSymbolicLink());
  assert.ok(lstatSync(join(root, "afile", "inner")).isDirectory());
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "must survive", "a symlink target is never touched");
  assert.deepEqual(readdirSync(outside), ["keep.txt"]);
});

test("prepare: directories an install made unwritable (mode 500, 555) are emptied anyway", () => {
  const root = fresh("modes");
  mkdirSync(join(root, "test-results", "sub"), { recursive: true });
  writeFileSync(join(root, "test-results", "sub", "f"), "x");
  chmodSync(join(root, "test-results", "sub"), 0o500);
  chmodSync(join(root, "test-results"), 0o500);
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  chmodSync(join(root, "node_modules"), 0o555);
  const r = spawnSync(process.execPath, [PREPARE, root, "test-results", "node_modules/.cache"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(join(root, "test-results")), []);
  assert.ok(lstatSync(join(root, "node_modules", ".cache")).isDirectory());
});

test("prepare: a tree that cannot be emptied is exit 3 with a reason, not a crash", () => {
  const root = fresh("deep");
  const script = `const fs=require("fs");process.chdir(process.argv[1]);fs.mkdirSync("test-results");process.chdir("test-results");for(let i=0;i<40;i++){const n="d".repeat(200);fs.mkdirSync(n);process.chdir(n)}`;
  assert.equal(spawnSync(process.execPath, ["-e", script, root]).status, 0);
  const r = spawnSync(process.execPath, [PREPARE, root, "test-results"], { encoding: "utf8" });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /cannot empty or create "test-results"/);
});

test("prepare: a host I/O error (EIO, EROFS, ENOSPC) is exit 4, infrastructure; a fault of the tree stays exit 3", () => {
  const root = fresh("hostio");
  const preload = join(dir, "inject.cjs");
  writeFileSync(preload, 'const fs=require("node:fs");fs.mkdirSync=()=>{const e=new Error("injected");e.code=process.env.KILN_TEST_ERRNO;throw e};require("node:module").syncBuiltinESMExports();');
  const run = (code: string) => spawnSync(process.execPath, ["--require", preload, PREPARE, root, "test-results"], { encoding: "utf8", env: { KILN_TEST_ERRNO: code } });
  for (const code of ["EIO", "EROFS", "ENOSPC"]) {
    const r = run(code);
    assert.equal(r.status, 4, code);
    assert.match(r.stderr, new RegExp(code));
  }
  assert.equal(run("EACCES").status, 3);
});

test("prepare: absolute paths and .. are refused and nothing outside is created", () => {
  const root = fresh("prep2");
  for (const bad of ["/abs", "../up", "a/../../b"]) assert.equal(spawnSync(process.execPath, [PREPARE, root, bad]).status, 2, bad);
  assert.ok(!existsSync(join(dir, "up")));
});

test("evidence: valid, invalid JSON, wrong schema and an oversized document", () => {
  const good = parseEvidence(Buffer.from(JSON.stringify({ passed: false, tiers: [{ tier: "V3", status: "fail", summary: "x" }] })));
  assert.equal(good.state, "valid");
  for (const bad of ["", "not json", "[]", '{"passed":"yes","tiers":[]}', '{"passed":true,"tiers":[]}', '{"passed":false,"tiers":[],"extra":1}', "x".repeat(MAX_EVIDENCE_BYTES + 1)]) {
    assert.equal(parseEvidence(Buffer.from(bad)).state, "unusable", bad.slice(0, 30));
  }
});
