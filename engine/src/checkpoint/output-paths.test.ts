import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { cleanup } from "../git/test-helpers.ts";
import { readCheckpointRecord } from "./assignment.ts";
import { CheckpointError, checkpointRun } from "./index.ts";
import { MAX_OMITTED_LISTED, outputPathsAt, summariseOmitted } from "./output-paths.ts";
import { listTree, makeFx, put, show } from "./test-fixtures.ts";
import type { Fx } from "./test-fixtures.ts";

// #199: test output that the agent leaves in its clone never gets into a checkpoint commit (spec 4.4 writable_paths, 5.5).
const dirs: string[] = [];
const stores: Fx["store"][] = [];
after(async () => {
  for (const s of stores) s.close();
  await cleanup(...dirs);
});
async function fx(files?: Parameters<typeof makeFx>[0], outputPaths: readonly string[] = ["coverage/", "test-results/"]): Promise<Fx> {
  const f = await makeFx(files);
  dirs.push(f.dir);
  stores.push(f.store);
  f.ctx.outputPaths = outputPaths;
  return f;
}
const tree = async (f: Fx, head: string): Promise<string[]> => (await listTree(f.project.engineGit, head)).sort();

describe("new files under an output path are not committed", () => {
  test("ignored and not ignored output, also when the repo's .gitignore says !coverage/ (it outranks info/exclude); other files stay", async () => {
    const f = await fx();
    await put(f.work, ".gitignore", "ignored/\n*.log\n!coverage/\n!test-results/\n");
    await put(f.work, "coverage/lcov.info", "x");
    await put(f.work, "coverage/deep/er/a.html", "x");
    await put(f.work, "test-results/r.xml", "x");
    await put(f.work, "src/new.ts", "new\n");
    const res = await checkpointRun(f.ctx, f.req());
    assert.deepEqual(await tree(f, res.head), [".gitignore", "AGENTS.md", "README.md", "src/a.ts", "src/new.ts"]);
    assert.equal(res.omitted.count, 3);
    assert.deepEqual(res.omitted.paths, ["coverage/deep/er/a.html", "coverage/lcov.info", "test-results/r.xml"]);
  });

  test("the paths are literal: * [ ! # backslash and spaces name only themselves, and a path with a glob does not take its neighbours", async () => {
    const odd = ["a*b", "x[1]", "!bang", "#hash", " lead", "trail ", "back\\slash", "sp ace"];
    const f = await fx(undefined, odd.map((p) => `${p}/`));
    for (const p of odd) await put(f.work, `${p}/out.txt`, "x");
    for (const decoy of ["aXb", "x1", "bang", "hash", "lead", "trail", "backslash", "space", "a*bc"]) await put(f.work, `${decoy}/keep.txt`, "k");
    const res = await checkpointRun(f.ctx, f.req());
    const names = await tree(f, res.head);
    assert.deepEqual(names.filter((n) => n.endsWith("out.txt")), [], "every literal path is left out");
    assert.equal(names.filter((n) => n.endsWith("keep.txt")).length, 9, "no neighbour is left out with it");
    assert.equal(res.omitted.count, odd.length);
  });

  test("a file the parent tracks under the path stays under version control: a change and a deletion are committed; a new file next to it is not", async () => {
    const f = await fx({ "README.md": "r\n", coverage: { "keep.txt": "old\n", "gone.txt": "bye\n" } });
    await put(f.work, "coverage/keep.txt", "changed\n");
    await put(f.work, "coverage/new.txt", "new\n");
    await (await import("node:fs/promises")).rm(join(f.work, "coverage/gone.txt"));
    const res = await checkpointRun(f.ctx, f.req());
    assert.equal(await show(f.project.engineGit, res.head, "coverage/keep.txt"), "changed\n");
    assert.equal(await show(f.project.engineGit, res.head, "coverage/gone.txt"), null, "the deletion is committed");
    assert.equal(await show(f.project.engineGit, res.head, "coverage/new.txt"), null);
    assert.deepEqual(res.omitted, { count: 1, paths: ["coverage/new.txt"] });
  });

  test("a link in place of the directory is left out, and so is a link inside it", async () => {
    const f = await fx();
    await mkdir(join(f.work, "elsewhere"), { recursive: true });
    await writeFile(join(f.work, "elsewhere/secret.txt"), "s");
    await symlink("elsewhere", join(f.work, "coverage"));
    await mkdir(join(f.work, "test-results"), { recursive: true });
    await symlink("../elsewhere/secret.txt", join(f.work, "test-results/l"));
    await put(f.work, "src/b.ts", "b\n");
    const res = await checkpointRun(f.ctx, f.req());
    assert.deepEqual((await tree(f, res.head)).filter((n) => n.startsWith("coverage") || n.startsWith("test-results")), []);
    assert.equal(await show(f.project.engineGit, res.head, "elsewhere/secret.txt"), "s", "what the link points to is an ordinary file of the repository");
    assert.equal(res.omitted.count, 2);
    assert.equal(await show(f.project.engineGit, res.head, "src/b.ts"), "b\n");
  });

  test("a big file under an output path is no reason to stop the run (the size limit is for what is committed)", async () => {
    const f = await fx();
    await put(f.work, "coverage/big.bin", Buffer.alloc(5000, 1));
    const res = await checkpointRun({ ...f.ctx, buildLimits: { maxFileBytes: 1000 } }, f.req());
    assert.equal(res.omitted.count, 1);
    const g = await fx();
    await put(g.work, "src/big.bin", Buffer.alloc(5000, 1));
    await assert.rejects(checkpointRun({ ...g.ctx, buildLimits: { maxFileBytes: 1000 } }, g.req()), (e) => e instanceof CheckpointError && e.code === "WORKSPACE_TOO_LARGE");
  });

  test("nothing is dropped in silence: the event holds the count and a bounded, cleaned list; a repeat after a crash carries it too", async () => {
    const f = await fx();
    for (let i = 0; i < MAX_OMITTED_LISTED + 10; i++) await put(f.work, `coverage/f${String(i).padStart(3, "0")}.txt`, "x");
    await put(f.work, "coverage/esc\u001b[31mred.txt", "x");
    const res = await checkpointRun(f.ctx, f.req());
    const total = MAX_OMITTED_LISTED + 11;
    assert.equal(res.omitted.count, total);
    assert.equal(res.omitted.paths.length, MAX_OMITTED_LISTED);
    assert.ok(res.omitted.paths.every((p) => !p.includes("\u001b")), "terminal escapes are removed from the listed paths");
    const rec = readCheckpointRecord(f.store, "proj#1", res.head);
    assert.deepEqual(rec?.omitted, res.omitted);
    const again = await checkpointRun(f.ctx, f.req());
    assert.equal(again.reused, true);
    assert.deepEqual(again.omitted, res.omitted);
  });

  test("the paths must be plain relative paths: none that names the whole tree or leaves it; nothing is built then", async () => {
    for (const bad of [".", "", "/", "../x", "a/../b", "/abs", "a//b"]) {
      const f = await fx(undefined, [bad]);
      await put(f.work, "src/b.ts", "b\n");
      await assert.rejects(checkpointRun(f.ctx, f.req()), (e) => e instanceof CheckpointError && e.code === "BAD_REQUEST", JSON.stringify(bad));
    }
  });
});

describe("the listed paths are one line each, and two names never look the same", () => {
  test("a line break, U+2028, U+2029, a terminal escape and a name that is not UTF-8 are escaped; different names give different labels", async () => {
    const f = await fx();
    for (const name of ["a\nb.txt", "a\rb.txt", "a\u2028b.txt", "a\u2029b.txt", "a\u001b[31mb.txt", "a\u202eb.txt"]) await put(f.work, `coverage/${name}`, "x");
    const res = await checkpointRun(f.ctx, f.req());
    assert.equal(res.omitted.count, 6);
    for (const p of res.omitted.paths) assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202e]/u.test(p), `one clean line: ${JSON.stringify(p)}`);
    assert.equal(new Set(res.omitted.paths).size, 6, "no two names show the same");
    // Names that are not UTF-8 (a file system that allows them): both would decode to U+FFFD, the label must tell them apart.
    const bytes = summariseOmitted(["coverage/\xff", "coverage/\xfe", "coverage/\u00e2\u0082", "coverage/ok"]);
    assert.equal(new Set(bytes.paths).size, 4);
    assert.ok(bytes.paths.every((p) => !p.includes("\ufffd") && !p.includes("\xff")), JSON.stringify(bytes.paths));
  });
});

// outputPathsAt: whatever the project file at the base is, a file that cannot be used gives NO paths (nothing is left out, nothing is lost) and the reason.
describe("outputPathsAt", () => {
  const PROJECT = (writable: string): string => `kiln: 1
id: proj
repo: { path: /x, remote: github.com/acme/app, base_branch: main }
commands:
  setup_install: make -f Makefile setup-install
  setup_generate: make -f Makefile setup-generate
  start: make -f Makefile start
  healthcheck: make -f Makefile healthcheck
  verify: scripts/verify
workspace:
  ports: { app: 3000 }
  writable_paths: [${writable}]
agents:
  implement: { runtime: claude, model: claude-sonnet-4-5 }
  evaluate: { runtime: claude, model: claude-opus-4-5 }
  plan: { runtime: claude, model: claude-sonnet-4-5 }
limits: { max_attempts: 3, max_runs: 12, max_infra_retries: 2, stage_timeout_min: 5, run_budget_usd: 1, task_budget_usd: 20 }
knowledge: { index: AGENTS.md }
`;
  const at = async (files: Parameters<typeof makeFx>[0]): Promise<{ f: Fx; sha: string }> => {
    const f = await makeFx(files);
    dirs.push(f.dir);
    stores.push(f.store);
    return { f, sha: f.base };
  };

  test("a valid project file gives its writable_paths", async () => {
    const { f, sha } = await at({ ".kiln": { "project.yaml": PROJECT("src, out") } });
    const r = await outputPathsAt(f.project.engineGit, sha);
    assert.equal(r.unread, undefined);
    assert.deepEqual([...r.paths].sort(), ["out", "src"]);
  });

  const unusable: Array<[string, Parameters<typeof makeFx>[0], RegExp]> = [
    ["YAML that does not parse", { ".kiln": { "project.yaml": "kiln: 1\nthis: [is not a project\n" } }, /project\.yaml at [0-9a-f]{12} cannot be read: \w+/],
    ["YAML that the schema refuses", { ".kiln": { "project.yaml": "kiln: 1\nid: proj\nworkspace: { writable_paths: [src] }\n" } }, /project\.yaml at [0-9a-f]{12} cannot be read: \w+/],
    ["a project file that is a directory, not a file", { ".kiln": { "project.yaml": { "x": "y\n" } } }, /project\.yaml does not exist at [0-9a-f]{12}/],
    ["a project file that is far too big", { ".kiln": { "project.yaml": `${"# c\n".repeat(400_000)}${PROJECT("src")}` } }, /project\.yaml at [0-9a-f]{12} cannot be read: \w+/],
    ["no project file", { "README.md": "r\n" }, /project\.yaml does not exist at [0-9a-f]{12}/],
  ];
  for (const [name, files, why] of unusable) {
    test(`${name}: no paths, and the reason is named`, async () => {
      const { f, sha } = await at(files);
      const r = await outputPathsAt(f.project.engineGit, sha);
      assert.deepEqual(r.paths, []);
      assert.match(r.unread ?? "", why);
    });
  }

  test("a commit that git does not have: no paths, and the reason is named", async () => {
    const { f } = await at({ ".kiln": { "project.yaml": PROJECT("src") } });
    const r = await outputPathsAt(f.project.engineGit, "a".repeat(40));
    assert.deepEqual(r.paths, []);
    assert.match(r.unread ?? "", /project\.yaml at a{12} cannot be read: \w+/);
  });
});
