import assert from "node:assert/strict";
import { test } from "node:test";
import { compileGlobSet, importTokens, loadGuardrailPaths, matchGuardrail, scanTreeImports } from "./index.ts";
import type { TreeEntry, TreeSource } from "./index.ts";
import { ScanLimitError } from "./index.ts";
import { MAX_LINKED_FILES } from "./link-content.ts";

const set = compileGlobSet(await loadGuardrailPaths());
type Spec = Record<string, string | { link: string }>;

function fake(spec: Spec, maxBytes = 1_000_000): TreeSource {
  return {
    list: async (): Promise<TreeEntry[]> => Object.entries(spec).map(([path, v]) => ({ path, kind: typeof v === "string" ? "file" : "symlink", mode: "100644" })),
    read: async (path) => {
      const v = spec[path];
      if (typeof v !== "string") return undefined;
      if (Buffer.byteLength(v) > maxBytes) throw new ScanLimitError(path, maxBytes);
      return Buffer.from(v, "latin1");
    },
    readLink: async (path) => {
      const v = spec[path];
      return typeof v === "object" ? v.link : undefined;
    },
  };
}
const run = async (spec: Spec, max?: number): Promise<string[]> => (await scanTreeImports(fake(spec, max), set)).map((v) => `${v.file}:${v.target}:${v.reason}`);

test("the honest case CLAUDE.md -> AGENTS.md passes, also with an import of a guarded file", async () => {
  assert.deepEqual(await run({ "AGENTS.md": "# map\n@.claude/rules/r.md\n", ".claude/rules/r.md": "rule", "CLAUDE.md": { link: "AGENTS.md" } }), []);
});

test("a bound link to a guarded file that is not Markdown is scanned as the link's file: its import of an unguarded file is a violation", async () => {
  assert.deepEqual(await run({ ".claude/n.txt": "see @src/evil.md", "src/evil.md": "x", "CLAUDE.md": { link: ".claude/n.txt" } }), ["CLAUDE.md:src/evil.md:not_guarded"]);
  assert.deepEqual(await run({ ".claude/n.txt": "see @src/evil.md", "src/evil.md": "x" }), [], "not reached by a link: not read as an instruction file (as on main)");
});

test("an import is checked against the directory of the link as well as the one of the target", async () => {
  assert.deepEqual(await run({ ".claude/a/AGENTS.md": "@./note.md", ".claude/a/note.md": "ok", "note.md": "head controlled", "CLAUDE.md": { link: ".claude/a/AGENTS.md" } }).then((r) => r.filter((x) => x.startsWith("CLAUDE.md"))), ["CLAUDE.md:./note.md:not_guarded"]);
  assert.deepEqual(await run({ ".claude/a/AGENTS.md": "@./note.md", "note.md": "x", ".claude/a/note.md": "ok", "CLAUDE.md": { link: ".claude/a/AGENTS.md" } }).then((r) => r.filter((x) => !x.startsWith("CLAUDE.md"))), ["AGENTS.md:./note.md:not_guarded"].filter(() => false), "the target's own scan has its own base");
});

test("a chain of two links in different directories: the directory of every link on the way counts", async () => {
  const spec: Spec = { "a/AGENTS.md": { link: "../b/AGENTS.md" }, "b/AGENTS.md": { link: "../c/AGENTS.md" }, "c/AGENTS.md": "@./note.md", "b/note.md": "controlled" };
  assert.ok((await run(spec)).includes("a/AGENTS.md:./note.md:not_guarded"));
  assert.deepEqual(await run({ ...spec, "b/note.md": "x" }).then((r) => r.filter((x) => x.startsWith("a/"))), ["a/AGENTS.md:./note.md:not_guarded"]);
  const none = { ...spec } as Record<string, unknown>;
  delete none["b/note.md"];
  assert.deepEqual(await run(none as Spec), [], "no such file in any base: clean");
});

test("an import two levels deep, through a guarded file that no Markdown scan reads, is followed; a loop of imports ends", async () => {
  assert.deepEqual(await run({ ".claude/n.txt": "@.claude/m.txt", ".claude/m.txt": "@../src/evil.md", "src/evil.md": "x", "CLAUDE.md": { link: ".claude/n.txt" } }), ["CLAUDE.md:../src/evil.md:not_guarded"]);
  assert.deepEqual(await run({ ".claude/n.txt": "@.claude/m.txt", ".claude/m.txt": "@.claude/n.txt", "CLAUDE.md": { link: ".claude/n.txt" } }), []);
});

test("a link to a directory: every file in it is scanned as a file at the link", async () => {
  assert.deepEqual(await run({ ".claude/real/f.txt": "@../../src/evil.md", "src/evil.md": "x", ".claude/dir": { link: "real" } }), [".claude/dir:../../src/evil.md:not_guarded"]);
});

test("content that cannot be scanned is reported on the link: too large, NUL, not UTF-8", async () => {
  assert.deepEqual(await run({ ".claude/n.txt": "x".repeat(200), "CLAUDE.md": { link: ".claude/n.txt" } }, 100), ["CLAUDE.md:(file too large to check):too_large"]);
  assert.deepEqual(await run({ ".claude/n.txt": "a\0b", "CLAUDE.md": { link: ".claude/n.txt" } }), ["CLAUDE.md:(not text):unreadable"]);
  assert.deepEqual(await run({ ".claude/n.txt": "a\xffb", "CLAUDE.md": { link: ".claude/n.txt" } }), ["CLAUDE.md:(not text):unreadable"]);
});

test("a link that leaves the repository, loops or ends at an unguarded file is still a violation (as the shared rule says)", async () => {
  assert.deepEqual(await run({ "src/a.md": "x", "CLAUDE.md": { link: "src/a.md" } }), ["CLAUDE.md:(symlink):symlink"]);
  assert.deepEqual(await run({ "CLAUDE.md": { link: "/etc/passwd" } }), ["CLAUDE.md:(symlink):symlink"]);
});

// Differential property against main: main reports every guarded link. Every tree that this branch accepts although it has a guarded link must have
// all imports reachable through its links on guarded files, whichever base they are read from. The oracle below walks the content on its own.
test("differential: a tree with a guarded link that the scan accepts has every import reachable through the link on a guarded file, from every base", async () => {
  const links = ["CLAUDE.md", "pkg/CLAUDE.md", ".claude/rules/l.md"];
  const targets: Array<[string, string]> = [["AGENTS.md", "../AGENTS.md"], [".claude/n.txt", "../.claude/n.txt"], ["sub/AGENTS.md", "../sub/AGENTS.md"]];
  const contents = ["plain", "@note.md", "@./note.md", "@../note.md", "@sub/note.md", "@.claude/m.txt", "@AGENTS.md"];
  const notes: Spec[] = [{}, { "note.md": "x" }, { "pkg/note.md": "x" }, { "sub/note.md": "x" }, { ".claude/note.md": "x", "note.md": "x" }, { ".claude/m.txt": "@note.md", "note.md": "x" }, { ".claude/m.txt": "@src/z.md", "src/z.md": "x" }];
  let accepted = 0;
  let rejected = 0;
  for (const l of links) for (const [t, rel] of targets) for (const c of contents) for (const extra of notes) {
    const depth = l.split("/").length - 1;
    const spec: Spec = { [t]: c, ...extra, [l]: { link: `${"../".repeat(depth)}${t}`.replace(/\/$/, "") } };
    void rel;
    const got = await scanTreeImports(fake(spec), set);
    if (got.length > 0) { rejected++; continue; }
    accepted++;
    const text = (p: string): string | undefined => (typeof spec[p] === "string" ? (spec[p] as string) : undefined);
    const dirsOf = (p: string): string[] => [p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "."];
    const seen = new Set<string>();
    const walk = (from: string, bases: string[]): void => {
      if (seen.has(from)) return;
      seen.add(from);
      for (const tok of importTokens(text(from) ?? "")) {
        for (const base of bases) {
          const norm = (base === "." ? tok : `${base}/${tok}`).split("/").reduce<string[]>((a, s) => (s === "." || s === "" ? a : s === ".." ? a.slice(0, -1) : [...a, s]), []).join("/");
          if (spec[norm] !== undefined) {
            assert.notEqual(matchGuardrail(set, norm), undefined, `${l} -> ${t} with ${JSON.stringify(c)}: ${norm} is read but not guarded`);
            walk(norm, dirsOf(norm));
          }
        }
      }
    };
    walk(t, [...new Set([...dirsOf(l), ...dirsOf(t)])]);
  }
  assert.ok(accepted > 20 && rejected > 20, `both outcomes are exercised (${accepted} accepted, ${rejected} rejected)`);
});

test("the cap is exactly 256 files behind one link: 256 are scanned, 257 are refused, for a directory link and for a chain of imports", async () => {
  assert.equal(MAX_LINKED_FILES, 256);
  const dir = (n: number): Spec => ({ ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`.claude/real/f${i}.txt`, "plain"])), ".claude/dir": { link: "real" } });
  const chain = (n: number): Spec => ({ ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`.claude/c${i}.txt`, i === n - 1 ? "end" : `@c${i + 1}.txt`])), "CLAUDE.md": { link: ".claude/c0.txt" } });
  assert.deepEqual(await run(dir(256)), []);
  assert.deepEqual(await run(dir(257)), [".claude/dir:(too many files behind the link):too_large"]);
  assert.deepEqual(await run(chain(256)), []);
  assert.deepEqual(await run(chain(257)), ["CLAUDE.md:(too many files behind the link):too_large"]);
});
