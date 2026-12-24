import assert from "node:assert/strict";
import { test } from "node:test";
import { INTAKE_COMMENT_MARKER, MAX_INTAKE_COMMENT_CHARS, clarificationComment, neutralize } from "./comment.ts";
import { MAX_QUESTIONS, MAX_QUESTION_CHARS } from "./llm.ts";
import type { Reason, ReasonCode } from "./types.ts";

const SECRET = "ghs_secrettokenvalue1234567890";
const ALL: ReasonCode[] = ["untrusted", "ticket-too-large", "missing-title", "missing-ac", "ac-too-large", "instruction-path", "high-risk", "invalid-depends-on", "invalid-type", "unclear"];

test("the engine's text comes first and every reason has its own sentence", () => {
  const seen = new Set<string>();
  for (const code of ALL) {
    const text = clarificationComment([{ code }], code === "unclear" ? ["Which one?"] : [], [SECRET]);
    const [marker, first] = text.split("\n");
    assert.match(marker ?? "", INTAKE_COMMENT_MARKER, code);
    assert.equal(first, "Kiln cannot start this ticket yet:", code);
    const line = text.split("\n").find((l) => l.startsWith("- "));
    assert.ok(line !== undefined && !seen.has(line), code);
    seen.add(line);
  }
  assert.match(clarificationComment([{ code: "missing-ac" }], [], []), /Acceptance criteria/);
  assert.match(clarificationComment([{ code: "instruction-path" }], [], []), /done by a person/);
  assert.match(clarificationComment([{ code: "untrusted" }], [], []), /Kiln only works on tickets whose current text was written, or approved with the ready label, by a person with write access/);
});

test("text of the ticket or the model is made inert: no mention, no link, no image, no html, no hidden character, one line", () => {
  const out = neutralize("Hi @octocat see https://evil.example/x [click](http://a.b) ![i](u) <script>a</script>\n`code`\u202e\u0007 ok", [SECRET], 500);
  assert.doesNotMatch(out, /@(?!\u200b)/);
  assert.doesNotMatch(out, /:\/\/(?<!:\u200b\/\/)/);
  assert.doesNotMatch(out, /\]\(/);
  assert.doesNotMatch(out, /!\[/);
  assert.doesNotMatch(out, /<script>/);
  assert.doesNotMatch(out, /[\n\u202e\u0007`]/);
  assert.match(out, /ok$/);
});

test("a secret is removed from every ticket-derived part, in the detail and in a question", () => {
  const reasons: Reason[] = [{ code: "invalid-depends-on", detail: `${SECRET}` }, { code: "unclear" }];
  const text = clarificationComment(reasons, [`token ${SECRET}?`], [SECRET]);
  assert.doesNotMatch(text, /ghs_secret/);
  assert.match(text, /\[redacted\]/);
});

test("each part has a size cap and so does the whole comment", () => {
  assert.equal(Array.from(neutralize("x".repeat(1_000), [], 200)).length, 203);
  const q = "q".repeat(MAX_QUESTION_CHARS * 3);
  const text = clarificationComment(ALL.map((code) => ({ code, detail: "d".repeat(1_000) })), Array.from({ length: MAX_QUESTIONS * 4 }, () => q), []);
  assert.ok(Array.from(text).length <= MAX_INTAKE_COMMENT_CHARS + 3 + 40, "the marker line is added to the capped body");
  const found = text.split("\n").filter((l) => l.startsWith("  - Found:"));
  assert.ok(found.length > 0 && found.every((l) => Array.from(l).length <= 200 + 40), "the detail of a reason is cut at 200 characters");
  const one = clarificationComment([{ code: "unclear" }], [q], []);
  assert.ok(one.split("\n").every((l) => Array.from(l).length <= MAX_QUESTION_CHARS + 10));
});

test("a question that is empty after cleaning is dropped", () => {
  const text = clarificationComment([{ code: "unclear" }], ["\u200b\u0007 ", "Real?"], []);
  assert.equal(text.split("\n").filter((l) => l.startsWith("  - ")).length, 1);
});

test("the marker is a hash of the text: the same text has the same marker, any other text has another one", () => {
  const a = clarificationComment([{ code: "missing-ac" }], [], []);
  assert.equal(clarificationComment([{ code: "missing-ac" }], [], []).split("\n")[0], a.split("\n")[0]);
  assert.notEqual(clarificationComment([{ code: "missing-ac" }, { code: "untrusted" }], [], []).split("\n")[0], a.split("\n")[0]);
  assert.notEqual(clarificationComment([{ code: "unclear" }], ["a?"], []).split("\n")[0], clarificationComment([{ code: "unclear" }], ["b?"], []).split("\n")[0]);
});
