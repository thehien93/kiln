import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { exportTree, exportTreeObject } from "./export.ts";
import { planGraderFiles } from "./grader-files.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture } from "./test-fixture.ts";

let fx: Fixture;
before(async () => { fx = await buildFixture(); });
after(async () => { await fx.cleanup(); });

/** Every entry of a tar, extracted: path, kind, permission bits, and the bytes or the link target. */
function entries(tar: Buffer): Map<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "kiln-eq-"));
  const out = join(dir, "x");
  mkdirSync(out);
  execFileSync("tar", ["-xf", "-", "-C", out, "--no-same-permissions"], { input: tar, maxBuffer: 1 << 28 });
  const seen = new Map<string, string>();
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(out, rel)).sort()) {
      const path = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(join(out, path));
      if (st.isSymbolicLink()) seen.set(path, `link ${readlinkSync(join(out, path))}`);
      else if (st.isDirectory()) { seen.set(path, "dir"); walk(path); }
      else seen.set(path, `file ${(st.mode & 0o111) === 0 ? "-" : "x"} ${readFileSync(join(out, path)).toString("base64")}`);
    }
  };
  walk("");
  return seen;
}

test("B4: the tree that is written for a head with a graded-as-absent name exports the same entries, modes and bytes as the commit, except those names (executable bit, empty file, spaces, non-ASCII, links, export-ignore and export-subst)", async () => {
  const sha = await fx.commit({
    "bin/run.sh": ["100755", "#!/bin/sh\n"], "a b/\u00fcn\u00ef c\u00f6de.txt": "x\n", "docs/link": ["120000", "readme.md"], "docs/readme.md": "x\n", "empty.txt": "", "ignored.txt": "not ignored\n",
    ".gitattributes": "ignored.txt export-ignore\n*.md export-subst\n* text eol=crlf\n", "README.md": "$Format:%H$\n", "jest.config.cjs": ["120000", "/opt/shared/jest.config.js"],
  });
  const plan = await planGraderFiles({ project: fx.project, sha });
  assert.deepEqual([...plan.absent.keys()], ["jest.config.cjs"]);
  assert.ok(plan.checkoutTree !== undefined);
  const viaCommit = entries((await exportTree(fx.project, sha)).tar);
  const viaTree = entries((await exportTreeObject(fx.project, plan.checkoutTree!)).tar);
  viaCommit.delete("jest.config.cjs");
  assert.deepEqual([...viaTree], [...viaCommit]);
  assert.equal(viaTree.get("README.md"), `file - ${Buffer.from("$Format:%H$\n").toString("base64")}`, "export-subst did not run: the bytes are the blob's");
  assert.ok(viaTree.has("ignored.txt"), "export-ignore did not drop the file");
  assert.match(viaTree.get("bin/run.sh")!, /^file x /);
  assert.equal(viaTree.get("empty.txt"), "file - ");
  assert.equal(viaTree.get("docs/link"), "link readme.md");
  assert.ok(viaTree.has("a b/\u00fcn\u00ef c\u00f6de.txt"));
});
