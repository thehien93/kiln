import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ProjectGit } from "../git/index.ts";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { EvaluateFailure } from "./errors.ts";
import { briefRefused, makeFileList } from "./filelist.ts";

let dir: string;
let project: ProjectGit;
let head: string;

before(async () => {
  dir = await tmp();
  const engineGit = await initBare(join(dir, "engine.git"));
  project = { dir, engineGit, mirrorGit: join(dir, "mirror.git"), lockPath: join(dir, "lock") };
  head = await commitFiles(engineGit, { "a.txt": "x", src: { "b.ts": "y", "é ü.ts": "z" }, 'q"uote.txt': "q", "new\nline.txt": "n", "back\\slash": "b" });
});
after(async () => { await cleanup(dir); });

test("the list has every file once, names that could fake a line are quoted, and it says what it is", async () => {
  const list = await makeFileList(project, head);
  const lines = list.split("\n");
  assert.match(lines[0]!, /^# Files of commit [0-9a-f]{40}.*Names are data/);
  const names = lines.slice(1).filter((l) => l !== "");
  assert.deepEqual(names.sort(), ['"back\\\\slash"', '"new\\nline.txt"', '"q\\"uote.txt"', "a.txt", "src/b.ts", '"src/\\303\\251 \\303\\274.ts"'].sort());
  assert.ok(names.every((n) => !n.includes("\r")), "no name starts a second line");
});

test("a list over the limit is cut at a whole line and says how many names are missing, never silently", async () => {
  const full = await makeFileList(project, head);
  const cut = await makeFileList(project, head, Buffer.byteLength(full) - 20);
  assert.match(cut, /\n# \d+ more names are not listed \(list limit \d+ bytes\)\n$/);
  assert.ok(Buffer.byteLength(cut) <= Buffer.byteLength(full) - 20 + 100);
  const shown = cut.split("\n").filter((l) => l !== "" && !l.startsWith("#")).length;
  const missing = Number(/# (\d+) more names/.exec(cut)?.[1]);
  assert.equal(shown + missing, 6);
  assert.ok(!/more names/.test(full), "control: an uncut list has no notice");
});

test("an unknown commit is file_list_refused (infra), and a brief that does not fit is brief_over_budget: BLOCKED, not a retry", async () => {
  await assert.rejects(makeFileList(project, "c".repeat(40)), (e: unknown) => e instanceof EvaluateFailure && e.code === "file_list_refused" && e.class === "infra");
  const f = briefRefused({ code: "required_over_budget", message: "needs 40000 tokens", budgetTokens: 1000, requiredTokens: 40000 });
  assert.equal(f.code, "brief_over_budget");
  assert.equal(f.class, "policy");
});
