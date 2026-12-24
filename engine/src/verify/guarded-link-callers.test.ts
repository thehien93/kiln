import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { compileGlobSet, gitTreeSource, loadGuardrailPaths, scanTreeImports } from "../guardrails/index.ts";
import { ExportRejectedError } from "./errors.ts";
import { planGraderFiles } from "./grader-files.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture } from "./test-fixture.ts";

// One tree per case, judged by BOTH callers of the one rule: the export (planGraderFiles) and the import scan (scanTreeImports).
// Invariant (G1): the scan accepts a guarded link if and only if the export binds it, so nothing the export refuses or grades as absent is accepted.
let fx: Fixture;
before(async () => { fx = await buildFixture(); });
after(async () => { await fx.cleanup(); });
const set = compileGlobSet(await loadGuardrailPaths());

type L = [string, string];
const link = (t: string): L => ["120000", t];
type Outcome = "bound" | "absent" | "refused";
const chain = (n: number): Record<string, L> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`.claude/c${i}`, link(i === n - 1 ? "../AGENTS.md" : `c${i + 1}`)]));

const cases: Array<{ name: string; files: Record<string, string | L>; path: string; want: Outcome }> = [
  { name: "CLAUDE.md -> AGENTS.md (the ordinary case)", files: { "CLAUDE.md": link("AGENTS.md") }, path: "CLAUDE.md", want: "bound" },
  { name: "a chain of links that ends at a guarded file", files: { ".claude/a.md": link("b.md"), ".claude/b.md": link("../AGENTS.md") }, path: ".claude/a.md", want: "bound" },
  { name: "a parent directory that is a guarded link", files: { ".claude/skills": link("real"), ".claude/real/f.md": "x\n", ".claude/via.md": link("skills/f.md") }, path: ".claude/via.md", want: "bound" },
  { name: "a link to a directory of guarded files", files: { ".claude/dir": link("real"), ".claude/real/f.md": "x\n" }, path: ".claude/dir", want: "bound" },
  { name: "a chain of exactly 16 hops", files: chain(17), path: ".claude/c0", want: "bound" },
  { name: "absolute target", files: { ".claude/abs.md": link("/etc/passwd") }, path: ".claude/abs.md", want: "absent" },
  { name: "a target above the root", files: { ".claude/up.md": link("../../x") }, path: ".claude/up.md", want: "absent" },
  { name: "a chain that leaves the repository", files: { ".claude/a.md": link("b.md"), ".claude/b.md": link("../../x") }, path: ".claude/a.md", want: "absent" },
  { name: "a loop", files: { ".claude/l1": link("l2"), ".claude/l2": link("l1") }, path: ".claude/l1", want: "refused" },
  { name: "a chain of 17 hops", files: chain(18), path: ".claude/c0", want: "refused" },
  { name: "an unguarded file at the end", files: { "src/a.ts": "x\n", ".claude/u.md": link("../src/a.ts") }, path: ".claude/u.md", want: "refused" },
  { name: "a path that does not exist", files: { ".claude/m.md": link("nothing.md") }, path: ".claude/m.md", want: "refused" },
  { name: "the root of the repository", files: { ".claude/root": link("..") }, path: ".claude/root", want: "refused" },
  { name: "a directory with an unguarded file", files: { "src/a.ts": "x\n", ".claude/srcdir": link("../src") }, path: ".claude/srcdir", want: "refused" },
  { name: "a directory with a link inside", files: { ".claude/dir": link("d"), ".claude/d/ok.md": "x\n", ".claude/d/inner": link("../../AGENTS.md") }, path: ".claude/dir", want: "refused" },
  { name: "a submodule at the end", files: { ".claude/sub": ["160000", "a".repeat(40)], ".claude/tosub": link("sub") }, path: ".claude/tosub", want: "refused" },
];

async function viaExport(sha: string, path: string): Promise<Outcome> {
  try {
    const g = await planGraderFiles({ project: fx.project, sha });
    return g.guardedLinks.has(path) ? "bound" : g.absent.has(path) ? "absent" : assert.fail(`${path} is neither bound nor absent`);
  } catch (e) {
    if (e instanceof ExportRejectedError) return "refused";
    throw e;
  }
}

describe("one rule for a guarded symlink, through both callers", () => {
  for (const c of cases) {
    test(c.name, async () => {
      const sha = await fx.commit({ "AGENTS.md": "# map\n", ...c.files });
      assert.equal(await viaExport(sha, c.path), c.want, "export");
      const hits = (await scanTreeImports(gitTreeSource(fx.project.engineGit, sha), set)).filter((v) => v.file === c.path);
      assert.deepEqual(hits.map((v) => v.reason), c.want === "bound" ? [] : [hits[0]?.reason], "scan");
      assert.equal(hits.length === 0, c.want === "bound", `the scan accepts ${c.path} exactly when the export binds it`);
    });
  }
});
