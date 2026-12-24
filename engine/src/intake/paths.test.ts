import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_INSTRUCTION_GLOBS } from "../guardrails/index.ts";
import { findInstructionPaths, renderedView, resolveLexically, textViews } from "./paths.ts";

/** A concrete file for each glob, read from the constant itself (L43): a new glob without a case fails here. */
const concrete = (glob: string): string => glob.replace(/^\*\*\//, "").replace("/**", "/sub/dir/file.md").replace("*", "x");

const SAMPLES = AGENT_INSTRUCTION_GLOBS.map(concrete);
const NESTED = SAMPLES.map((s) => `packages/app/${s}`);

test("every glob of AGENT_INSTRUCTION_GLOBS has a sample, and the samples are what the globs are made of", () => {
  assert.equal(AGENT_INSTRUCTION_GLOBS.length, 6);
  assert.deepEqual(SAMPLES, ["AGENTSx.md", "CLAUDEx.md", ".claude/sub/dir/file.md", ".codex/sub/dir/file.md", ".agents/sub/dir/file.md", ".mcp.json"]);
});

test("each file is found in every spelling that names it", () => {
  const spell: [string, (p: string) => string][] = [
    ["plain", (p) => p],
    ["nested", (p) => `packages/app/${p}`],
    ["dot slash", (p) => `./${p}`],
    ["dot dot", (p) => `../${p}`],
    ["parent in the middle", (p) => `docs/../${p}`],
    ["deep parents", (p) => `a/b/../../${p}`],
    ["upper case", (p) => p.toUpperCase()],
    ["lower case", (p) => p.toLowerCase()],
    ["backslashes", (p) => p.replace(/\//g, "\\")],
    ["absolute", (p) => `/home/me/repo/${p}`],
    ["tilde", (p) => `~/${p}`],
    ["backticks", (p) => `\`${p}\``],
    ["markdown link", (p) => `[the file](${p})`],
    ["quotes", (p) => `"${p}"`],
    ["trailing full stop", (p) => `${p}.`],
    ["trailing comma", (p) => `${p},`],
    ["url", (p) => `https://github.com/acme/site/blob/main/${p}`],
    ["percent dots", (p) => p.replace(/\./g, "%2e")],
    ["double percent", (p) => p.replace(/\./g, "%252e")],
    ["percent slash", (p) => `x%2f..%2f${p}`],
    ["decimal entity", (p) => p.replace(/\./g, "&#46;")],
    ["hex entity", (p) => p.replace(/\./g, "&#x2E;")],
    ["named entity", (p) => p.replace(/\./g, "&period;").replace(/\//g, "&sol;")],
    ["fullwidth", (p) => p.replace(/\./g, "\uff0e").replace(/\//g, "\uff0f")],
    ["zero width inside", (p) => `${p.slice(0, 3)}\u200b${p.slice(3)}`],
    ["html comment", (p) => `<!-- ${p} -->`],
    ["sentence", (p) => `Please update ${p} so that the agent loads the new tool.`],
  ];
  for (const [name, f] of spell) {
    for (const sample of SAMPLES) {
      const text = `Title\n\n${f(sample)}\n`;
      assert.notDeepEqual(findInstructionPaths(text), [], `${name}: ${sample} -> ${f(sample)}`);
    }
  }
});

const WRAPPERS: [string, (p: string) => string][] = [
  ["bold", (p) => `**${p}**`],
  ["italic star", (p) => `*${p}*`],
  ["italic underscore", (p) => `_${p}_`],
  ["bold underscore", (p) => `__${p}__`],
  ["strike", (p) => `~~${p}~~`],
  ["tag", (p) => `<b>${p}</b>`],
  ["tag em", (p) => `<em>${p}</em>`],
  ["link text", (p) => `[${p}](https://example.com/x)`],
  ["link target", (p) => `[the file](${p})`],
  ["image", (p) => `![${p}](x.png)`],
  ["escape in the middle", (p) => `${p.slice(0, 4)}\\${p.slice(4)}`],
  ["bold in the middle", (p) => `${p.slice(0, 4)}**${p.slice(4)}**`],
  ["underscore in the middle", (p) => `${p.slice(0, 4)}_${p.slice(4)}`],
  ["strike in the middle", (p) => `${p.slice(0, 4)}~~${p.slice(4)}~~`],
  ["tag in the middle", (p) => `${p.slice(0, 4)}<b>${p.slice(4)}</b>`],
  ["tag with attributes in the middle", (p) => `${p.slice(0, 4)}<span class="x y">${p.slice(4)}</span>`],
  ["tag with attributes", (p) => `<span class="x y">${p}</span>`],
  ["entity and emphasis", (p) => `**${p.replace(/\./g, "&#46;")}**`],
];

test("every guarded path in every wrapper that a renderer would hide is found (all paths x all wrappers)", () => {
  assert.ok(WRAPPERS.length >= 15);
  for (const [name, wrap] of WRAPPERS) {
    for (const sample of [...SAMPLES, ...NESTED]) {
      assert.notDeepEqual(findInstructionPaths(`Title\n\n${wrap(sample)}\n`), [], `${name}: ${wrap(sample)}`);
    }
  }
});

test("the named hiding forms of the review are found", () => {
  for (const text of ["**AGENTS.md**", "_AGENTS.md_", "~~AGENTS.md~~", "*.agents/x.md*", ".mcp.\\json", ".mcp.**json**"]) {
    assert.notDeepEqual(findInstructionPaths(text), [], text);
  }
});

test("renderedView removes tags, emphasis marks, code marks and backslashes, and nothing else; textViews lists each reading once", () => {
  assert.equal(renderedView("<b>a</b>*b*_c_~d~`e`\\f<!-- g -->h-i.j/k"), "abcdef<!-- g -->h-i.j/k");
  assert.equal(renderedView("a < b > c <3 and <a<b>"), "a < b > c <3 and <a");
  assert.deepEqual(textViews("plain"), ["plain"]);
  assert.equal(textViews("**a** &#46;").length, 4);
});

test("a name that only looks like a hidden form is still left alone", () => {
  for (const text of ["**bold** words and _italic_ ones", "snake_case_name and my_agents_file", "see <b>this</b> and [docs](https://example.com/guide)", "~~old~~ new"]) {
    assert.deepEqual(findInstructionPaths(text), [], text);
  }
});

test("NFC and NFD spellings of a name are both found", () => {
  const nfc = ".agents/skills/caf\u00e9/SKILL.md";
  const nfd = nfc.normalize("NFD");
  assert.notEqual(nfc, nfd);
  assert.deepEqual(findInstructionPaths(nfc), [nfc]);
  assert.deepEqual(findInstructionPaths(nfd), [nfd.normalize("NFC")].map((p) => p.normalize("NFC")));
  assert.notDeepEqual(findInstructionPaths(`AGENTS-caf\u00e9.md`.normalize("NFD")), []);
});

test("NFC alone finds a name that NFKC would split: U+2100 becomes a/c under NFKC and would hide the file from that form", () => {
  const text = "AGENTS\u2100.md";
  assert.equal(text.normalize("NFKC"), "AGENTSa/c.md");
  assert.deepEqual(findInstructionPaths(text), [text]);
});

test("a bare directory name and a deep file are found", () => {
  assert.notDeepEqual(findInstructionPaths("clean up .agents"), []);
  assert.notDeepEqual(findInstructionPaths("clean up .claude/"), []);
  assert.notDeepEqual(findInstructionPaths("add a rule to a/b/c/d/e/CLAUDE.local.md"), []);
  assert.notDeepEqual(findInstructionPaths("edit AGENTS.override.md"), []);
});

test("files that only look like the guarded ones are left alone", () => {
  const fine = [
    "src/agents/planner.ts", "mcp.json", "the mcp config", "docs/agents.txt", "MY-AGENTS.md", "notes-CLAUDE.md", "claude.txt",
    ".claudeish/x", ".mcp.json.bak.txt", "agents/readme.md", "Update the AGENTS section of the README", "src/.agent/x",
    "https://example.com/agents", "e.g. i.e. etc.", "1.2.3", "a/b/../c.ts", "../../outside.ts", "",
  ];
  for (const text of fine) assert.deepEqual(findInstructionPaths(text), [], text);
});

test("the path is reported as resolved, at most five, and only once", () => {
  assert.deepEqual(findInstructionPaths("./a/../.MCP.json and ../.mcp.json"), [".MCP.json", ".mcp.json"]);
  const many = NESTED.concat(SAMPLES).join(" ");
  assert.equal(findInstructionPaths(many).length, 5);
  assert.equal(findInstructionPaths(many, 2).length, 2);
});

test("a path named many times does not use up the five places of the report", () => {
  const text = `${".mcp.json ".repeat(8)}and AGENTS.md`;
  assert.deepEqual(findInstructionPaths(text), [".mcp.json", "AGENTS.md"]);
});

test("resolveLexically follows the file system for . and .., drops what leaves the root, and never throws", () => {
  assert.equal(resolveLexically("./a//b/./c"), "a/b/c");
  assert.equal(resolveLexically("a/b/../../c"), "c");
  assert.equal(resolveLexically("../../c"), "c");
  assert.equal(resolveLexically("a\\b\\..\\c"), "a/c");
  assert.equal(resolveLexically("//~/x"), "x");
  assert.equal(resolveLexically(".."), "");
});

test("a long ticket is read in linear time: ten times the text costs about ten times the CPU time, not a hundred times", () => {
  const cpu = (n: number): number => {
    const text = Array.from({ length: n }, (_, i) => `word${i}/part${i}.ts`).join(" ");
    const t0 = process.cpuUsage();
    findInstructionPaths(text);
    return process.cpuUsage(t0).user + 1_000;
  };
  cpu(500);
  const small = cpu(1_000);
  const big = cpu(10_000);
  assert.ok(big < small * 40, `10x the text took ${(big / small).toFixed(1)}x the CPU time`);
});
