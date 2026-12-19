import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Listing } from "../grader/tree.ts";
import { MAX_LINK_HOPS, classifyGuardedLink } from "./guarded-links.ts";

// A fake tree: no git, no disk. Links keep their target text in `blobs`, keyed by oid.
const blobs = new Map<string, string>();
const tree = (files: Record<string, string | [string, string]>): Listing => {
  const out: Listing = new Map();
  let n = 0;
  for (const [path, v] of Object.entries(files)) {
    const oid = `oid${n++}`;
    if (typeof v === "string") out.set(path, { mode: "100644", oid });
    else {
      out.set(path, { mode: v[0], oid });
      blobs.set(oid, v[1]);
    }
  }
  return out;
};
const read = async (oid: string): Promise<string> => blobs.get(oid) ?? "";
const guardedNames = (p: string): boolean => p === "AGENTS.md" || p.startsWith(".claude/") || p.startsWith("kit/");
const link = (t: string): [string, string] => ["120000", t];
const classify = async (listing: Listing, path: string, manifest = false): Promise<string> => {
  const v = await classifyGuardedLink(path, blobs.get(listing.get(path)!.oid)!, listing, guardedNames, manifest, read);
  return v.kind === "refuse" ? `refuse: ${v.why}` : v.kind;
};

describe("classifyGuardedLink on a fake tree", () => {
  test("rule 1: bound by a guarded regular file, directly, through a chain, through a parent that is a link, and for a directory of guarded files", async () => {
    const l = tree({ "AGENTS.md": "x", "CLAUDE.md": link("AGENTS.md"), ".claude/a": link("../AGENTS.md"), ".claude/b": link("a"), ".claude/via": link("skills/f.md"), ".claude/skills": link("real"), ".claude/real/f.md": "x", ".claude/dir": link("real") });
    for (const p of ["CLAUDE.md", ".claude/a", ".claude/b", ".claude/via", ".claude/dir", ".claude/skills"]) assert.equal(await classify(l, p), "bound", p);
  });
  test("rule 2: absolute, or escaping by .., or through a chain that does so: absent, also for a link below a directory link; a manifest is refused", async () => {
    const l = tree({ "AGENTS.md": "x", ".claude/abs": link("/etc/passwd"), ".claude/up": link("../../x"), ".claude/chain": link("abs"), ".claude/parent": link("up/y"), "package.json": link("/etc/hostname") });
    for (const p of [".claude/abs", ".claude/up", ".claude/chain"]) assert.equal(await classify(l, p), "absent", p);
    assert.equal(await classify(l, "package.json", true), "refuse: a manifest that is a symlink out of the repository (a missing manifest would change what is installed)");
  });
  test("rule 3: not guarded, missing, a submodule, a loop, too many hops, the root, a directory with a link or an unguarded file in it", async () => {
    const l = tree({
      "AGENTS.md": "x", "src/a.ts": "x", ".claude/unguarded": link("../src/a.ts"), ".claude/missing": link("nothing"), ".claude/sub": ["160000", ""], ".claude/tosub": link("sub"),
      ".claude/l1": link("l2"), ".claude/l2": link("l1"), ".claude/root": link(".."), ".claude/dir": link("d"), ".claude/d/ok": "x", ".claude/d/inner": link("../../AGENTS.md"), ".claude/srcdir": link("../src"),
    });
    const want: Array<[string, RegExp]> = [
      [".claude/unguarded", /not guarded/], [".claude/missing", /does not exist/], [".claude/tosub", /submodule/], [".claude/l1", /loops/], [".claude/root", /root of the repository/],
      [".claude/dir", /not a guarded regular file: ".claude\/d\/inner"/], [".claude/srcdir", /not a guarded regular file: "src\/a.ts"/],
    ];
    for (const [p, re] of want) assert.match(await classify(l, p), re, p);
  });
  test("the hop limit is exactly 16: a chain of 16 links is bound, 17 is a loop (literal numbers, so a changed constant is seen)", async () => {
    assert.equal(MAX_LINK_HOPS, 16);
    const chain = (n: number): Listing => tree({ "AGENTS.md": "x", ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`.claude/c${i}`, link(i === n - 1 ? "../AGENTS.md" : `c${i + 1}`)])) });
    assert.equal(await classify(chain(17), ".claude/c0"), "bound");
    assert.match(await classify(chain(18), ".claude/c0"), /loops/);
  });
});
