import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDocker } from "../../src/workspace/docker-cli.ts";

// The fake writes the same 40000 bytes ("header\n" then a body) as one write or as 100-byte pieces; the
// reader limits output to 16 KiB and wants the first line. The result must not depend on how the bytes arrive.
async function fake(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-outlimit-"));
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const data = Buffer.concat([Buffer.from("header\\n"), Buffer.alloc(39993, 0x61)]);
if (process.argv[2] === "one") fs.writeSync(1, data);
else if (process.argv[2] === "err") fs.writeSync(2, data);
else { for (let i = 0; i < data.length; i += 100) { fs.writeSync(1, data.subarray(i, i + 100)); } }
setTimeout(() => {}, 10);
`);
  await chmod(bin, 0o755);
  return bin;
}
const LIMIT = 16 * 1024;

test("a chunk that crosses the limit is cut at the limit, not dropped; one big chunk and small pieces give the same result", async () => {
  const bin = await fake();
  const seen: Buffer[][] = [[], []];
  const one = await runDocker(["one"], { bin, timeoutMs: 20_000, maxOutputBytes: LIMIT, onStdout: (c) => seen[0]!.push(c) });
  const many = await runDocker(["many"], { bin, timeoutMs: 20_000, maxOutputBytes: LIMIT, onStdout: (c) => seen[1]!.push(c) });
  for (const [r, s] of [[one, seen[0]!], [many, seen[1]!]] as const) {
    assert.equal(r.truncated, true);
    assert.equal(r.stdout.length, LIMIT, "exactly the first limit bytes");
    assert.ok(r.stdout.toString("latin1", 0, 7) === "header\n", "the first line is there");
    assert.equal(Buffer.concat(s).length, LIMIT, "onStdout got the same prefix");
  }
  assert.ok(one.stdout.equals(many.stdout));
});

test("stderr is cut the same way; output exactly at the limit is not truncated", async () => {
  const bin = await fake();
  const e = await runDocker(["err"], { bin, timeoutMs: 20_000, maxOutputBytes: LIMIT });
  assert.equal(e.truncated, true);
  assert.equal(e.stderr.length, LIMIT);
  const exact = await runDocker(["one"], { bin, timeoutMs: 20_000, maxOutputBytes: 40_000 });
  assert.equal(exact.truncated, false);
  assert.equal(exact.stdout.length, 40_000);
  const over = await runDocker(["one"], { bin, timeoutMs: 20_000, maxOutputBytes: 39_999 });
  assert.equal(over.truncated, true);
  assert.equal(over.stdout.length, 39_999);
});
