import assert from "node:assert/strict";
import { test } from "node:test";
import type { Plan, Task, Verdict, VerifyResult } from "../contract/index.ts";
import { initDossier, freezeContract } from "../dossier/index.ts";
import { makeHome, PLAN, TASK_ID, TASK_YAML } from "../dossier/fixtures.ts";
import { MAX_DONE_BYTES, MAX_FINDINGS_SHOWN, MAX_ITEM_BYTES, MAX_LIST_ITEMS, MAX_PR_BODY_BYTES, buildPrBody, buildPrFromDossier, buildPrTitle } from "./body.ts";
import { PrError } from "./errors.ts";
import { codeBlock, codeSpan, cutBytes, defang, secretRules } from "./text.ts";
import { sha } from "./test-fixtures.ts";

const task: Task = {
  task_id: TASK_ID, type: "bugfix", title: "Fix RSVP encoding", objective: "o", acceptance_criteria: ["Emoji names are stored"],
  verification: { required: ["V1"] }, readiness: "ready", source: { tracker: "github", url: "https://github.com/acme/app/issues/142" },
};
const plan: Plan = PLAN;
const verify: VerifyResult = { passed: true, tiers: [{ tier: "V1", status: "pass", summary: "12 tests" }] };
const verdict: Verdict = {
  task_id: TASK_ID, head_sha: sha(7), agent: { runtime: "claude", model: "m" }, decision: "accept",
  criteria: { functional: "pass", scope: "pass", tests: "pass", code_quality: "pass" },
  acceptance_criteria: [{ ac_index: 1, status: "pass", evidence: "test emoji.test.ts" }],
  findings: [{ criterion: "tests", severity: "minor", file: "src/a.ts", line: 3, description: "name a test", repro: "r" }],
};
const build = (over: Partial<Parameters<typeof buildPrBody>[0]> = {}) => buildPrBody({ task, plan, verify, verdict, ...over });
const bytes = (s: string) => Buffer.byteLength(s);

/** What a Markdown reader would read as markup: the text with code spans and fenced blocks removed. */
function outsideCode(text: string): string {
  let out = "";
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const fence = /^(`{3,})/.exec(lines[i] as string);
    if (fence !== null) {
      const close = fence[1] as string;
      i++;
      while (i < lines.length && !(lines[i] as string).startsWith(close)) i++;
      continue;
    }
    out += `${stripSpans(lines[i] as string)}\n`;
  }
  return out;
}

function stripSpans(line: string): string {
  let out = "";
  for (let i = 0; i < line.length; ) {
    if (line[i] !== "`") {
      out += line[i++];
      continue;
    }
    let n = 0;
    while (line[i + n] === "`") n++;
    const close = line.indexOf("`".repeat(n), i + n);
    // A longer run does not close a shorter one: scan for a run of exactly n.
    let end = -1;
    for (let j = close; j !== -1; j = line.indexOf("`".repeat(n), j + 1)) {
      if (line[j - 1] !== "`" && line[j + n] !== "`") {
        end = j;
        break;
      }
    }
    if (end === -1) {
      out += line.slice(i, i + n);
      i += n;
    } else i = end + n;
  }
  return out;
}

const HOSTILE = [
  "@octocat please look", "closes #5", "Fixes acme/other#9", "resolved: https://github.com/acme/other/issues/9",
  "<!-- hidden -->", "<details><summary>x</summary>secret</details>", "[ref]: https://evil.example hidden", "![i](https://evil.example/p.png)",
  "``` \n# Heading\n```", "tick ` then <b>bold</b> ` more", "a `` b <i>x</i> ``` c", "zero\u200Bwidth \u202Eevil", "<script>alert(1)</script>",
];

test("the body shows the contract, the evidence and the verdict, and the same input gives the same text", () => {
  const a = build();
  assert.equal(a, build());
  for (const part of ["## Contract", "## Evidence", "## Verdict", "Decision: accept", `Head: ${sha(7)}`, "Verify: passed", "V1: pass", "Findings: 1", "Definition of done:", "Steps (3):", "Acceptance criteria (1):"]) {
    assert.ok(a.includes(part), part);
  }
  assert.ok(a.includes("Emoji names round-trip."));
  assert.ok(a.includes("Emoji names are stored"));
  assert.equal(buildPrTitle(task), "[kiln] Fix RSVP encoding");
});

test("text from a ticket or an agent cannot mention, close, hide or inject, in every field it can reach", () => {
  for (const h of HOSTILE) {
    const hostile = {
      task: { ...task, title: h, acceptance_criteria: [h], source: { tracker: "github", url: h } },
      plan: { ...plan, definition_of_done: h, steps: [{ id: h, title: h, description: h }] },
      verify: { passed: false, tiers: [{ tier: "V1" as const, status: "fail" as const, summary: h }] },
      verdict: {
        ...verdict,
        acceptance_criteria: [{ ac_index: 1, status: "fail" as const, evidence: h }],
        findings: [{ criterion: "tests" as const, severity: "major" as const, file: h, line: 1, description: h, repro: h }],
      },
    };
    const body = buildPrBody(hostile);
    const plain = outsideCode(body);
    assert.doesNotMatch(plain, /[<>@\[\]!]|https?:|#\d/, `outside code: ${JSON.stringify(h)}`);
    assert.doesNotMatch(body, /@[A-Za-z0-9_]/, "no mention anywhere");
    assert.doesNotMatch(body, /#[0-9]/, "no issue reference anywhere");
    assert.doesNotMatch(body, /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[:\s]*(?:\uFF03|GH-|https?:|[\w.-]+\/[\w.-]+\uFF03)/i, "a closing keyword is never followed by a reference");
    assert.doesNotMatch(body, /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/u, "no hidden characters");
    assert.doesNotMatch(buildPrTitle({ ...task, title: h }), /[@\n]|#\d/);
  }
});

test("a closing keyword and a mention are neutralised even before the code span (second layer alone)", () => {
  assert.equal(defang("closes #5 and Fixes acme/o#9, @octocat"), "[closes] ＃5 and [Fixes] acme/o＃9, ＠octocat");
  assert.equal(defang("resolved: https://x.example/i/1 and GH-4 fixes"), "[resolved]: https://x.example/i/1 and GH-4 fixes");
  assert.equal(defang("Fix the encoding, it closes the socket"), "Fix the encoding, it closes the socket");
  assert.equal(defang("a\u2028b\u200Bc\u0007d"), "a\nbc\uFFFDd");
});

test("a fence in the text cannot end the code block early", () => {
  const body = buildPrBody({ task, plan: { ...plan, definition_of_done: "````\n```\n## injected heading\n````\n# after" }, verify, verdict });
  assert.doesNotMatch(outsideCode(body), /injected|after/);
});

test("the body is bounded whatever the input size, in bytes (multibyte too), and shows how much it left out", () => {
  const big = "é".repeat(5000);
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: big, description: big }));
  const body = buildPrBody({
    task: { ...task, title: big, acceptance_criteria: Array.from({ length: 500 }, () => big) },
    plan: { ...plan, definition_of_done: big.repeat(20), steps: many(500) },
    verify: { passed: true, tiers: Array.from({ length: 200 }, () => ({ tier: "V1" as const, status: "pass" as const, summary: big })) },
    verdict: { ...verdict, acceptance_criteria: Array.from({ length: 300 }, (_, i) => ({ ac_index: i, status: "pass" as const, evidence: big })), findings: Array.from({ length: 400 }, () => ({ ...verdict.findings[0]!, description: big })) },
  });
  assert.ok(bytes(body) <= MAX_PR_BODY_BYTES, `${bytes(body)}`);
  assert.ok(body.includes(`... and ${500 - MAX_LIST_ITEMS} more (not shown)`));
  assert.ok(body.includes(`... and ${400 - MAX_FINDINGS_SHOWN} more (not shown)`));
});

test("limits sit on the byte: exactly the limit stays whole, one byte more is cut, a multibyte character is never split", () => {
  const exact = "é".repeat(MAX_ITEM_BYTES / 2);
  assert.equal(cutBytes(exact, MAX_ITEM_BYTES), exact);
  const over = `${exact}a`;
  const cut = cutBytes(over, MAX_ITEM_BYTES);
  assert.ok(bytes(cut) <= MAX_ITEM_BYTES && cut.endsWith("[cut]") && !cut.includes("\uFFFD"));
  assert.ok(cut.length < over.length - 0 || bytes(cut) < bytes(over));
  const one = buildPrBody({ task: { ...task, acceptance_criteria: [exact] }, plan, verify, verdict });
  assert.ok(one.includes(exact) && !one.includes("[cut]"));
  const two = buildPrBody({ task: { ...task, acceptance_criteria: [over] }, plan, verify, verdict });
  assert.ok(two.includes("[cut]"));
  const done = buildPrBody({ task, plan: { ...plan, definition_of_done: "é".repeat(MAX_DONE_BYTES) }, verify, verdict });
  assert.ok(done.includes("[cut]"), "the definition of done is cut by bytes, not characters");
});

// Built at run time: the repo's own secret scan reads this file and must not see a literal key.
const SECRETS: [string, string][] = [
  ["github-token", `ghp_${"A1b2C3d4E5".repeat(3)}`],
  ["aws-key", ["AKIA", "ABCDEFGHIJKLMNOP"].join("")],
  ["private-key", "-----BEGIN RSA PRIVATE KEY-----"],
  ["slack-token", ["xox", "b-1234567890-abcdefghij"].join("")],
  ["model-key", `sk-${"aZ09_-".repeat(5)}`],
  ["jwt", ["eyJ", "hbGciOiJIUzI1NiJ9", ".eyJ", "zdWIiOiIxMjM0NTYifQ", ".abcdefghijkl"].join("")],
  ["bearer", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123"],
  ["assigned-secret", "password = hunter2hunter2hunter2"],
];

test("every secret rule has its own case that only it flags, and the error names the rule but never the secret", () => {
  for (const [rule, text] of SECRETS) {
    assert.deepEqual(secretRules(text), [rule], rule);
    assert.deepEqual(secretRules(`prefix ${text} suffix`), [rule], `${rule} inside text`);
    for (const field of ["ac", "evidence", "title"] as const) {
      const run = () =>
        field === "title" ? buildPrTitle({ ...task, title: text }) : buildPrBody(field === "ac" ? { task: { ...task, acceptance_criteria: [text] }, plan, verify, verdict } : { task, plan, verify, verdict: { ...verdict, acceptance_criteria: [{ ac_index: 1, status: "pass", evidence: text }] } });
      assert.throws(run, (e: unknown) => e instanceof PrError && e.code === "SECRET_IN_BODY" && e.message.includes(rule) && !e.message.includes(text.slice(8)), `${rule} in ${field}`);
    }
  }
  assert.deepEqual(secretRules("Emoji names, token handling and a password field"), []);
});

test("a secret that would be cut in half by the size limit is still found (cut after scan, L110)", () => {
  const token = SECRETS[0]![1];
  const filler = "x".repeat(MAX_ITEM_BYTES - 12);
  assert.throws(() => buildPrBody({ task: { ...task, acceptance_criteria: [`${filler} ${token}`] }, plan, verify, verdict }), /SECRET|secret/);
  const doneFiller = "x".repeat(MAX_DONE_BYTES - 10);
  assert.throws(() => buildPrBody({ task, plan: { ...plan, definition_of_done: `${doneFiller} ${token}` }, verify, verdict }), /secret/);
});

test("a value the engine holds is refused in raw and base64 form", () => {
  const known = "zz-engine-held-value-0123456789";
  for (const text of [`see ${known}`, Buffer.from(known).toString("base64")]) {
    assert.throws(() => build({ task: { ...task, acceptance_criteria: [text] }, knownSecrets: [known] }), (e: unknown) => e instanceof PrError && e.code === "SECRET_IN_BODY" && !e.message.includes(known));
  }
  assert.doesNotThrow(() => build({ knownSecrets: [known] }));
});

test("the verdict head must be a full SHA", () => {
  assert.throws(() => build({ verdict: { ...verdict, head_sha: "abc" } }), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT");
});

test("the title is one line cut by characters, not bytes", () => {
  const t = buildPrTitle({ ...task, title: `${"é".repeat(300)}\nsecond line` });
  assert.equal(Array.from(t).length, "[kiln] ".length + 200);
  assert.doesNotMatch(t, /\n/);
});

test("from the dossier: the task and the frozen plan come from disk, and an unfrozen contract is refused", () => {
  const home = makeHome();
  const { dossier } = initDossier(home, "wedding-invite", TASK_YAML);
  const args = { home, projectId: "wedding-invite", taskId: TASK_ID };
  assert.throws(() => buildPrFromDossier(args, { verify, verdict }), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT");
  freezeContract(dossier, PLAN, "# contract\n");
  const out = buildPrFromDossier(args, { verify, verdict });
  assert.equal(out.title, "[kiln] Fix RSVP encoding");
  assert.ok(out.body.includes("Emoji guest names are stored intact") && out.body.includes("Emoji names round-trip."));
});

test("worst case: every list full, every item at its limit, with the characters that cost most, stays under the body limit", () => {
  for (const big of ["`".repeat(300), "\u{1F600}".repeat(300), "é".repeat(300), "<".repeat(300)]) {
    const f = { criterion: "tests" as const, severity: "major" as const, file: big, line: 1, description: big, repro: "" };
    const body = buildPrBody({
      task: { ...task, title: big, acceptance_criteria: Array.from({ length: 500 }, () => big), source: { tracker: "g", url: big } },
      plan: { ...plan, definition_of_done: big.repeat(100), steps: Array.from({ length: 500 }, () => ({ id: big, title: big, description: "" })) },
      verify: { passed: true, tiers: Array.from({ length: 500 }, () => ({ tier: "V1" as const, status: "pass" as const, summary: big })) },
      verdict: { ...verdict, acceptance_criteria: Array.from({ length: 500 }, (_, i) => ({ ac_index: i, status: "pass" as const, evidence: big })), findings: Array.from({ length: 500 }, () => f) },
    });
    assert.ok(bytes(body) < MAX_PR_BODY_BYTES - 5000, `${bytes(body)} bytes for ${big.slice(0, 2)}`);
    assert.doesNotMatch(outsideCode(body), /[<>`]/);
  }
});

test("a code span and a code block use a fence longer than any backtick run inside", () => {
  assert.equal(codeSpan("a ` b"), "`` a ` b ``");
  assert.equal(codeSpan("a `` b ` c"), "``` a `` b ` c ```");
  assert.equal(codeSpan("plain"), "` plain `");
  assert.equal(codeBlock("x"), "```text\nx\n```");
  assert.equal(codeBlock("```\ny"), "````text\n```\ny\n````");
});
