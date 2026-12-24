import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_INSTRUCTION_GLOBS } from "../guardrails/index.ts";
import { runGate } from "./gate.ts";
import { parseTicket } from "./parse.ts";
import { findInstructionPaths, UNRESOLVABLE } from "./paths.ts";
import type { Meter } from "./render.ts";
import { MAX_RENDER_ROUNDS, MAX_VIEW_CHARS, renderOnce, textViews } from "./render.ts";
import { GOOD_BODY, ticketOf } from "./test-fixtures.ts";
import { DEFAULT_RISK_POLICY } from "./types.ts";

const concrete = (glob: string): string => glob.replace(/^\*\*\//, "").replace("/**", "/sub/dir/file.md").replace("*", "x");
const NAMES = [...AGENT_INSTRUCTION_GLOBS.map(concrete), "packages/app/.agents/sub/x.md"];

// Everything a renderer does not show, as a separator that can sit anywhere inside a name.
const SEPARATORS: [string, string][] = [
  ["closed comment", "<!-- x -->"],
  ["empty comment", "<!---->"],
  ["bold marks", "**"],
  ["underscore", "_"],
  ["strike", "~~"],
  ["code mark", "`"],
  ["backslash", "\\"],
  ["tag pair", "<b></b>"],
  ["tag with attributes", '<span class="a b">'],
  ["line break tag", "<br/>"],
  ["zero width", "\u200b"],
  ["zero width entity", "&#8203;"],
  ["empty link", "[](u)"],
  ["autolink", "<https://example.com>"],
  ["reference use", "[][r]"],
  ["cdata", "<![CDATA[x]]>"],
  ["cdata with angle", "<![CDATA[a<b]]>"],
  ["processing instruction", "<?x y?>"],
  ["doctype", "<!DOCTYPE x>"],
];

test("every guarded name, split at EVERY position by every separator, is found", () => {
  for (const name of NAMES) {
    for (let i = 1; i < name.length; i++) {
      for (const [label, sep] of SEPARATORS) {
        const text = `${name.slice(0, i)}${sep}${name.slice(i)}`;
        assert.notDeepEqual(findInstructionPaths(text), [], `${label} at ${i}: ${text}`);
      }
    }
  }
});

test("every guarded name, split at every position by every ordered pair of two different separators, is found", () => {
  const some = SEPARATORS.filter(([l]) => !["zero width entity", "reference use", "autolink", "empty comment", "cdata with angle"].includes(l));
  for (const name of NAMES.slice(0, 6)) {
    for (let i = 1; i < name.length; i++) {
      for (const [la, a] of some) {
        for (const [lb, b] of some) {
          if (la === lb) continue;
          const text = `${name.slice(0, i)}${a}${b}${name.slice(i)}`;
          assert.notDeepEqual(findInstructionPaths(text), [], `${la}+${lb} at ${i}: ${text}`);
        }
      }
    }
  }
});

test("a link or an image around a part of the name, next to plain text of the rest, is found", () => {
  for (const name of NAMES) {
    for (let i = 1; i < name.length; i++) {
      const [l, r] = [name.slice(0, i), name.slice(i)];
      const forms = [
        `[${l}](u)${r}`, `${l}[${r}](u)`, `[${l}](a)[${r}](b)`, `![${l}](u.png)${r}`, `[${l}][ref]${r}\n\n[ref]: http://x`,
        `[${l}](u(1))${r}`, `[**${l}**](u)_${r}_`, `${l}<!-- c -->[${r}](u)`,
      ];
      for (const text of forms) assert.notDeepEqual(findInstructionPaths(text), [], text);
    }
  }
});

test("the four forms of the review, and a comment that is not closed", () => {
  for (const text of ["AGEN<!-- x -->TS.md", "[AGENTS](u).md", "[AGENTS.](u)md", "[AGEN](a)[TS.md](b)", "AGEN<!--TS.md", ".mc<!--p.json"]) {
    assert.notDeepEqual(findInstructionPaths(text), [], text);
  }
});

test("a link whose parenthesis is never closed is not a link: its text is still searched", () => {
  for (const text of ["see ](AGENTS.md", "[x](.mcp.json", "[x](a(b) .mcp.json"]) assert.notDeepEqual(findInstructionPaths(text), [], text);
});

test("a reasonable nesting settles: the round limit is not tiny", () => {
  const nested = `${"<x".repeat(6)}${">".repeat(6)}AGENTS.md`;
  assert.equal(renderOnce(nested, "drop").settled, true);
  assert.notDeepEqual(findInstructionPaths(nested), [UNRESOLVABLE]);
  assert.ok(MAX_RENDER_ROUNDS >= 8);
});

test("a link target is searched too: the file can be named only there", () => {
  assert.notDeepEqual(findInstructionPaths("[the config](.mcp.json)"), []);
  assert.notDeepEqual(findInstructionPaths("<https://example.com/.mcp.json>"), []);
  assert.notDeepEqual(findInstructionPaths("[x][r]\n\n[r]: AGENTS.md"), []);
});

test("text that only looks like a hidden name is left alone", () => {
  for (const text of ["[docs](https://example.com/guide) and [more][1]\n\n[1]: https://example.com", "a <!-- note --> b", "AGENT<!-- x -->S plural", "f(x) = [1, 2](3)"]) {
    assert.deepEqual(findInstructionPaths(text), [], text);
  }
});

test("the view removes until nothing changes, and a text that still changes after the last round is refused", () => {
  const nest = (n: number) => `${"<".repeat(n)}a${">".repeat(n)}`;
  assert.equal(renderOnce("AGEN<!-- x -->TS", "drop").text, "AGENTS");
  assert.equal(renderOnce(nest(3), "drop").settled, true);
  const deep = `${"<a".repeat(MAX_RENDER_ROUNDS * 4)}${">".repeat(MAX_RENDER_ROUNDS * 4)}`;
  assert.equal(textViews(deep).settled, false);
  assert.deepEqual(findInstructionPaths(deep), [UNRESOLVABLE]);
  const gate = runGate(ticketOf({ body: `${GOOD_BODY}\n${deep}` }), parseTicket(ticketOf({ body: `${GOOD_BODY}\n${deep}` })), DEFAULT_RISK_POLICY);
  assert.deepEqual(gate.map((r) => r.code), ["instruction-path", "high-risk"], "the path gate and the risk scan both refuse it");
});

test("exactly the last allowed round settles; one round more does not (bound tested both ways)", () => {
  // each round removes one level of `<b>...</b>`-free nesting of the form <x<x<x...>>>
  const nested = (n: number) => `${"<x".repeat(n)}${">".repeat(n)}`;
  let settledMax = 0;
  for (let n = 1; n < MAX_RENDER_ROUNDS * 3; n++) if (renderOnce(nested(n), "drop").settled) settledMax = n;
  assert.ok(settledMax >= MAX_RENDER_ROUNDS - 1 && settledMax < MAX_RENDER_ROUNDS * 3 - 1, `settled up to ${settledMax}`);
  assert.equal(renderOnce(nested(settledMax + 1), "drop").settled, false);
});

test("the views grow linearly: ten times the text costs about ten times the CPU time", () => {
  const cpu = (n: number): number => {
    const text = Array.from({ length: n }, (_, i) => `[w${i}](u${i}) <b>x${i}</b> **y** <!-- c${i} -->`).join(" ");
    const t0 = process.cpuUsage();
    textViews(text);
    return process.cpuUsage(t0).user + 1_000;
  };
  cpu(300);
  const small = cpu(600);
  const big = cpu(6_000);
  assert.ok(big < small * 40, `10x the text took ${(big / small).toFixed(1)}x the CPU time`);
});

const SIXTY_FOUR_KB = 64 * 1024;
const repeatTo = (unit: string): string => unit.repeat(Math.ceil(SIXTY_FOUR_KB / unit.length)).slice(0, SIXTY_FOUR_KB);

test("work, not time: the reviewer's inputs and every separator repeated to 64 KB cost a bounded number of steps", () => {
  const inputs = ["](", "](a", "[](", "((((](", "](((", ")](", "<!", "<?", "<a", "<", "[", "]", "<!--", "&#", "&", "\\", ...SEPARATORS.map(([, v]) => v)];
  for (const unit of inputs) {
    const text = repeatTo(unit);
    const meter: Meter = { steps: 0 };
    const t0 = process.cpuUsage();
    const v = textViews(text, meter);
    const ms = process.cpuUsage(t0).user / 1000;
    assert.ok(meter.steps <= text.length * MAX_RENDER_ROUNDS * 2 * 4, `${JSON.stringify(unit)}: ${meter.steps} steps for ${text.length} chars`);
    assert.ok(ms < 3000, `${JSON.stringify(unit)} took ${ms} ms`);
    assert.equal(typeof v.settled, "boolean");
  }
  const meter: Meter = { steps: 0 };
  textViews("](".repeat(32_000), meter);
  assert.ok(meter.steps < 64_000 * 40, `${meter.steps} steps`);
});

test("steps grow linearly: twice the text, about twice the steps", () => {
  const steps = (n: number): number => {
    const meter: Meter = { steps: 0 };
    textViews("](".repeat(n), meter);
    return meter.steps;
  };
  assert.ok(steps(16_000) <= steps(8_000) * 2.2);
});

test("a text over the stated size is refused unread", () => {
  const big = "a".repeat(MAX_VIEW_CHARS + 1);
  const meter: Meter = { steps: 0 };
  assert.equal(textViews(big, meter).settled, false);
  assert.equal(meter.steps, 0);
  assert.deepEqual(findInstructionPaths(big), [UNRESOLVABLE]);
});

test("a declaration or a CDATA section inside a name is removed, as a comment is", () => {
  for (const text of ["AGEN<![CDATA[x]]>TS.md", ".mc<?php x ?>p.json", "AG<!DOCTYPE x>ENTS.md"]) assert.notDeepEqual(findInstructionPaths(text), [], text);
  assert.deepEqual(findInstructionPaths("a <!unclosed AGENT"), []);
});
