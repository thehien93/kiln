import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runGit } from "../git/index.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { exportTree } from "./export.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture } from "./test-fixture.ts";

let fx: Fixture;
before(async () => { fx = await buildFixture(); });
after(async () => { await fx.cleanup(); });

function tarBytes(tar: Buffer, member: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = execFile("tar", ["-xOf", "-", member], { maxBuffer: 1024 * 1024, encoding: "buffer" }, (e, out) => (e ? reject(e) : resolve(out)));
    p.stdin!.end(tar);
  });
}

test("the export is the blob byte for byte: eol, text, ident, working-tree-encoding and a filter do not touch it", async () => {
  const files = { "lf.txt": "a\nb\n", "crlf.txt": "a\r\nb\r\n", "id.txt": "$Id$\n", "w.u16": "héllo\n", "f.dat": "lower\n" };
  const sha = await commitFiles(fx.project.engineGit, {
    ...files, ".gitattributes": "*.txt text eol=crlf\nid.txt ident\n*.u16 working-tree-encoding=UTF-16\nf.dat filter=up\n",
  }, { branch: "bytes", date: "2026-05-01T00:00:00Z" });
  const configFile = join(fx.project.engineGit, "config");
  const original = await readFile(configFile, "utf8");
  await appendFile(configFile, '[filter "up"]\n\tsmudge = tr a-z A-Z\n');
  try {
    await rm(join(fx.project.engineGit, "info", "attributes"), { force: true });
    const control = (await runGit(["archive", "--format=tar", sha], { gitDir: fx.project.engineGit })).stdout;
    const e = await exportTree(fx.project, sha);
    for (const name of Object.keys(files)) {
      const blob = (await runGit(["cat-file", "blob", `${sha}:${name}`], { gitDir: fx.project.engineGit })).stdout;
      assert.ok((await tarBytes(e.tar, name)).equals(blob), `${name} must equal its blob`);
      if (name === "crlf.txt") continue; // already CRLF: eol=crlf leaves it alone, so it is no control
      assert.ok(!(await tarBytes(control, name)).equals(blob), `control: without the attributes git archive converts ${name}`);
    }
  } finally {
    await writeFile(configFile, original);
  }
});
