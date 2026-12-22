import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, test } from "node:test";

const exec = promisify(execFile);
const DIR = fileURLToPath(new URL("../../../kit/images/eval/", import.meta.url));
const WALKER = join(DIR, "kiln-tree-walk.mjs");
const DEFANG = join(DIR, "kiln-defang-links.mjs");
const dirs: string[] = [];
after(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });

type Run = { code: number; stderr: string };
async function run(script: string, dir: string, limits: Record<string, string>): Promise<Run> {
  try {
    await exec("node", [script, dir], { env: { PATH: process.env["PATH"] ?? "", ...limits } });
    return { code: 0, stderr: "" };
  } catch (e) {
    const x = e as { code: number; stderr: string };
    return { code: x.code, stderr: x.stderr };
  }
}
async function tree(files: Record<string, number>): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "kiln-limits-"));
  dirs.push(d);
  for (const [n, size] of Object.entries(files)) await writeFile(join(d, n), Buffer.alloc(size, 97));
  return d;
}

// Each limit is tried at the limit and one over, in both scripts: the exit is 3 and only 3 means "over a limit" (check.ts and
// container.ts turn it into policy). A comparison moved by one in either script turns one of these red.
for (const [name, script] of [["walk", WALKER], ["defang", DEFANG]] as const) {
  test(`${name}: the byte limit is exact: N bytes pass, N+1 is exit 3`, async () => {
    const at = await tree({ a: 3, b: 2 });
    const over = await tree({ a: 3, b: 3 });
    assert.equal((await run(script, at, { KILN_WALK_MAX_BYTES: "5" })).code, 0);
    const r = await run(script, over, { KILN_WALK_MAX_BYTES: "5" });
    assert.equal(r.code, 3);
    assert.match(r.stderr, /more than 5 bytes/);
  });

  test(`${name}: the entry limit is exact: N entries pass, N+1 is exit 3`, async () => {
    const at = await tree({ a: 1, b: 1, c: 1 });
    const over = await tree({ a: 1, b: 1, c: 1, d: 1 });
    assert.equal((await run(script, at, { KILN_WALK_MAX_ENTRIES: "3" })).code, 0);
    const r = await run(script, over, { KILN_WALK_MAX_ENTRIES: "3" });
    assert.equal(r.code, 3);
    assert.match(r.stderr, /more than 3 entries/);
  });
}

test("defang counts a link as the file it becomes (its target text); a failure that is not a limit is not exit 3", async () => {
  const d = await tree({ a: 2 });
  await symlink("xyz", join(d, "l"));
  assert.equal((await run(DEFANG, d, { KILN_WALK_MAX_BYTES: "5" })).code, 0, "2 + 3 bytes: at the limit");
  const e = await tree({ a: 3 });
  await symlink("xyz", join(e, "l"));
  assert.equal((await run(DEFANG, e, { KILN_WALK_MAX_BYTES: "5" })).code, 3, "3 + 3 bytes: over by one");
  assert.equal((await run(WALKER, d, { KILN_WALK_MAX_BYTES: "5" })).code, 0, "the walk does not count a link as a file");
  const noArg = await exec("node", [WALKER], { env: { PATH: process.env["PATH"] ?? "" } }).then(() => 0, (x: { code: number }) => x.code);
  assert.equal(noArg, 5, "the walker's other failures exit 5");
});

test("one shared value: neither script holds its own copy of a limit", async () => {
  for (const f of ["kiln-tree-walk.mjs", "kiln-defang-links.mjs"]) {
    const text = await readFile(join(DIR, f), "utf8");
    assert.match(text, /from "\.\/kiln-limits\.mjs"/, f);
    assert.ok(!/KILN_WALK_MAX|200000|1024 \*\* 3/.test(text), `${f} has its own copy`);
  }
  assert.match(await readFile(join(DIR, "kiln-limits.mjs"), "utf8"), /KILN_WALK_MAX_ENTRIES/);
});
