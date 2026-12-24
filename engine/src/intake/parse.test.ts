import assert from "node:assert/strict";
import { test } from "node:test";
import { contentHash, gateFingerprint } from "./hash.ts";
import { parseTicket, taskTypeOf } from "./parse.ts";
import { GOOD_BODY, ticketOf } from "./test-fixtures.ts";
import { DEFAULT_RISK_POLICY } from "./types.ts";

const parse = (body: string, labels: string[] = []) => parseTicket(ticketOf({ body, labels }));

test("acceptance criteria are read from bullets, numbers and checkboxes under an English, Vietnamese or short heading", () => {
  for (const h of ["## Acceptance criteria", "### Acceptance Criteria:", "# AC", "## Tiêu chí nghiệm thu", "## acceptance"]) {
    assert.deepEqual(parse(`Intro\n\n${h}\n- one\n* two\n+ three\n1. four\n2) five\n- [ ] six\n- [x] seven\n`).acceptanceCriteria, ["one", "two", "three", "four", "five", "six", "seven"], h);
  }
});

test("what is not a criterion is not counted: empty boxes, hidden comments, placeholders, an unfilled Gherkin skeleton, intro prose", () => {
  const ac = (lines: string[]) => parse(`## Acceptance criteria\n${lines.join("\n")}\n`).acceptanceCriteria;
  assert.deepEqual(ac(["- [ ]", "- [x]  ", "-", "- <!-- describe the check -->"]), []);
  assert.deepEqual(ac(["- TBD", "- todo", "- n/a", "- ...", "- …", "- ?", "- none"]), []);
  assert.deepEqual(ac(["- Given ... When ... Then ...", "- Given <context>", "- When", "- Given a, When b, Then c"]), ["Given a, When b, Then c"]);
  assert.deepEqual(ac(["These must hold:", "- real"]), ["real"]);
  assert.deepEqual(parse("## Acceptance criteria\n<!-- \n- hidden\n").acceptanceCriteria, [], "an unclosed comment hides to the end");
});

test("criteria written as paragraphs and continuation lines are one criterion each", () => {
  assert.deepEqual(parse("## AC\nGiven a\nWhen b\nThen c\n\nGiven d When e Then f\n").acceptanceCriteria, ["Given a When b Then c", "Given d When e Then f"]);
  assert.deepEqual(parse("## AC\n- first line\n  second line\n- next\n").acceptanceCriteria, ["first line second line", "next"]);
});

test("a heading inside a code fence is text, and the other headings stay in the description", () => {
  const p = parse("Intro\n\n```\n## Acceptance criteria\n- not one\n```\n\n## Steps\ndo it\n\n## AC\n- real\n");
  assert.deepEqual(p.acceptanceCriteria, ["real"]);
  assert.match(p.description, /not one/);
  assert.match(p.description, /## Steps\ndo it/);
});

test("constraints and dependencies come from their own sections or from a `Depends on:` line", () => {
  const p = parse("Text\n\nDepends on: #140, #141\n- depends_on: #142\n\n## Constraints\n- no schema change\n\n## Dependencies\n- #143\n- #140\n\n## AC\n- x\n");
  assert.deepEqual(p.dependsOn, ["140", "141", "142", "143"]);
  assert.deepEqual(p.constraints, ["no schema change"]);
  assert.equal(p.description, "Text");
  assert.deepEqual(p.invalidDependsOn, []);
});

test("a dependency that is not `#<number>` of this project is kept apart, with the text cut", () => {
  const p = parse(`Depends on: #1, acme/other#5, soon, #0, #01, ${"x".repeat(200)}\n## AC\n- x\n`);
  assert.deepEqual(p.dependsOn, ["1"]);
  assert.deepEqual(p.invalidDependsOn.map((t) => t.slice(0, 9)), ["acme/othe", "soon,".slice(0, 4), "#0", "#01", "xxxxxxxxx"]);
  assert.ok(p.invalidDependsOn.every((t) => t.length <= 80));
});

test("the task type is the one type label, `feature` without one, and undefined for two or an unknown", () => {
  assert.equal(taskTypeOf(parse("x", [])), "feature");
  assert.equal(taskTypeOf(parse("x", ["type:bugfix"])), "bugfix");
  assert.equal(taskTypeOf(parse("x", ["Type:Docs", "type:docs"])), "docs");
  assert.equal(taskTypeOf(parse("x", ["type:bugfix", "type:docs"])), undefined);
  assert.equal(taskTypeOf(parse("x", ["type:epic"])), undefined);
});

const hashOf = (over: Parameters<typeof ticketOf>[0]) => contentHash(parseTicket(ticketOf(over)));
const base = hashOf({});

test("the hash ignores what the engine or the tracker writes: labels, state, close data, time, line ends, trailing space, hidden comments, constraints", () => {
  assert.equal(hashOf({ labels: ["kiln:running", "bug"] }), base);
  assert.equal(hashOf({ open: false, stateReason: "completed", closedAt: "2026-12-05T00:00:00Z" }), base);
  assert.equal(hashOf({ updatedAt: "2027-01-01T00:00:00Z", url: "https://github.com/acme/site/issues/43", ref: "43" }), base);
  assert.equal(hashOf({ body: GOOD_BODY.replace(/\n/g, "\r\n") }), base);
  assert.equal(hashOf({ body: `${GOOD_BODY}\n\n\n  ` }), base);
  assert.equal(hashOf({ body: `<!-- note -->${GOOD_BODY}` }), base);
  assert.equal(hashOf({ title: "  RSVP   form loses emoji " }), base);
  assert.equal(hashOf({ body: `${GOOD_BODY}\n\n## Constraints\n- keep it small\n` }), base, "the spec lists four fields; constraints are not one");
});

test("the hash changes with each of the four fields, and with moving text from one field to another", () => {
  assert.notEqual(hashOf({ title: "RSVP form loses emojis" }), base);
  assert.notEqual(hashOf({ body: GOOD_BODY.replace("loses", "drops") }), base);
  assert.notEqual(hashOf({ body: GOOD_BODY.replace("Then the saved", "Then the stored") }), base);
  assert.notEqual(hashOf({ body: `${GOOD_BODY}\n- a third criterion\n` }), base);
  assert.notEqual(hashOf({ body: `${GOOD_BODY}\n\nDepends on: #7\n` }), base);
  const a = contentHash({ title: "a", description: "b", acceptanceCriteria: [], dependsOn: [], invalidDependsOn: [] });
  const b = contentHash({ title: "ab", description: "", acceptanceCriteria: [], dependsOn: [], invalidDependsOn: [] });
  const c = contentHash({ title: "a", description: "", acceptanceCriteria: ["b"], dependsOn: [], invalidDependsOn: [] });
  assert.equal(new Set([a, b, c]).size, 3);
});

test("the order of dependencies does not matter, and a bad dependency token counts", () => {
  const h = (d: string[], bad: string[] = []) => contentHash({ title: "t", description: "", acceptanceCriteria: ["a"], dependsOn: d, invalidDependsOn: bad });
  assert.equal(h(["1", "2"]), h(["2", "1", "1"]));
  assert.notEqual(h(["1"]), h(["1"], ["soon"]));
  assert.notEqual(h(["1"]), h(["2"]));
});

test("the gate fingerprint follows the high-risk labels and the allow label, in any case, and nothing else", () => {
  const f = (labels: string[], trusted = true) => gateFingerprint({ labels }, DEFAULT_RISK_POLICY, trusted);
  const none = f([]);
  assert.equal(f(["bug", "kiln:ready", "kiln:running"]), none);
  assert.notEqual(f(["kiln:allow-high-risk"]), none);
  assert.equal(f(["KILN:ALLOW-HIGH-RISK"]), f(["kiln:allow-high-risk"]));
  for (const l of DEFAULT_RISK_POLICY.labels) assert.notEqual(f([l]), none, l);
  assert.equal(f(["auth", "payment"]), f(["payment", "auth", "auth"]));
  assert.notEqual(f([], false), f([], true), "a maintainer who approves a waiting ticket changes the fingerprint");
});
