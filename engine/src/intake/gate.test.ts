import assert from "node:assert/strict";
import { test } from "node:test";
import { findHighRisk, runGate } from "./gate.ts";
import { parseTicket } from "./parse.ts";
import { GOOD_BODY, ticketOf } from "./test-fixtures.ts";
import { MAX_AC_ITEMS, MAX_AC_ITEM_CHARS, MAX_TICKET_BYTES, bytes } from "./text.ts";
import { DEFAULT_RISK_POLICY } from "./types.ts";
import type { Reason, RiskPolicy } from "./types.ts";
import type { TrackerTicket } from "../tracker/types.ts";

const gate = (over: Partial<TrackerTicket>, policy: RiskPolicy = DEFAULT_RISK_POLICY): Reason[] => {
  const t = ticketOf(over);
  return runGate(t, parseTicket(t), policy);
};
const codes = (over: Partial<TrackerTicket>, policy?: RiskPolicy): string[] => gate(over, policy).map((r) => r.code);

test("a ticket with checkable acceptance criteria and nothing risky passes the gate", () => {
  assert.deepEqual(gate({}), []);
});

test("a title with nothing readable in it is refused", () => {
  for (const title of ["", "   ", "\u200b\u200b", "\u0007"]) assert.deepEqual(codes({ title }), ["missing-title"], JSON.stringify(title));
});

test("a ticket without acceptance criteria is not ready, whatever else it has", () => {
  for (const body of ["", "Just fix it.", "## Acceptance criteria\n", "## Acceptance criteria\n- [ ]\n- TBD\n", "## Description\n- a bullet that is not a criterion\n"]) {
    assert.deepEqual(codes({ body }), ["missing-ac"], JSON.stringify(body));
  }
});

test("a ticket of exactly the byte limit passes and one byte more does not; multibyte text has fewer characters than bytes (L132)", () => {
  const head = "T";
  const fill = (n: number) => {
    const pad = "é".repeat(Math.floor(n / 2)) + (n % 2 === 1 ? "a" : "");
    return `${GOOD_BODY}\n\n${pad}`;
  };
  const room = MAX_TICKET_BYTES - bytes(head) - bytes(`${GOOD_BODY}\n\n`);
  const exact = fill(room);
  assert.equal(bytes(head) + bytes(exact), MAX_TICKET_BYTES);
  assert.ok(Array.from(exact).length < bytes(exact), "fewer characters than bytes");
  assert.deepEqual(codes({ title: head, body: exact }), []);
  assert.deepEqual(codes({ title: head, body: `${exact}a` }), ["ticket-too-large"]);
  assert.deepEqual(codes({ title: "TT", body: exact }), ["ticket-too-large"], "the title counts too");
});

test("the number and the length of acceptance criteria have a limit, tested just under and just over", () => {
  const list = (n: number) => `## AC\n${Array.from({ length: n }, (_, i) => `- criterion ${i}`).join("\n")}`;
  assert.deepEqual(codes({ body: list(MAX_AC_ITEMS) }), []);
  assert.deepEqual(codes({ body: list(MAX_AC_ITEMS + 1) }), ["ac-too-large"]);
  assert.deepEqual(codes({ body: `## AC\n- ${"é".repeat(MAX_AC_ITEM_CHARS)}` }), []);
  assert.deepEqual(codes({ body: `## AC\n- ${"é".repeat(MAX_AC_ITEM_CHARS + 1)}` }), ["ac-too-large"]);
});

test("a ticket that names a file of AGENT_INSTRUCTION_GLOBS is stopped, in the title, the body or a criterion", () => {
  for (const t of [
    { title: "Update .mcp.json" },
    { body: `${GOOD_BODY}\n- Then the file ./.MCP.json lists the server.` },
    { body: GOOD_BODY.replace("Then the saved", "Then .agents/skills/x/SKILL.md and the saved") },
    { body: `${GOOD_BODY}\n\nSee a/../.agents/rules.md` },
  ]) {
    const r = gate(t);
    assert.deepEqual(r.map((x) => x.code), ["instruction-path"], JSON.stringify(t));
    assert.match(r[0]?.detail ?? "", /mcp\.json|agents/i);
  }
});

test("every default high-risk keyword and label stops the ticket; the allow label lifts it", () => {
  for (const w of DEFAULT_RISK_POLICY.keywords) {
    assert.deepEqual(codes({ title: `Fix ${w.toUpperCase()} bug`, body: GOOD_BODY }), ["high-risk"], w);
    assert.deepEqual(codes({ body: `${GOOD_BODY}\n\nThe ${w}.` }), ["high-risk"], w);
    assert.deepEqual(codes({ body: `${GOOD_BODY}\n\nThe ${w}`, labels: ["kiln:allow-high-risk"] }), [], w);
  }
  for (const l of DEFAULT_RISK_POLICY.labels) {
    assert.deepEqual(codes({ labels: [l.toUpperCase()] }), ["high-risk"], l);
    assert.deepEqual(codes({ labels: [l, "Kiln:Allow-High-Risk"] }), [], l);
  }
});

test("a risk keyword is a whole word: author, authority, authentic and the like pass; snake_case and punctuation do not hide it", () => {
  for (const ok of ["The author of the post", "authority", "authentic look", "unauthorized", "preauth", "xoauth", "5auth"]) assert.deepEqual(codes({ body: `${GOOD_BODY}\n${ok}` }), [], ok);
  for (const bad of ["auth_token is stale", "(auth)", "re-auth flow", "AUTH.", "ＡＵＴＨ", "pay\u200bment"]) {
    assert.deepEqual(codes({ body: `${GOOD_BODY}\n${bad}` }), ["high-risk"], bad);
  }
  assert.deepEqual(codes({ body: `${GOOD_BODY}\n<!-- login -->` }), ["high-risk"], "hidden text is read too");
  for (const hidden of ["pay**ment**", "_auth_", "~~login~~", "pass<b>word</b>", "auth\\entication", "<em>billing</em>"]) {
    assert.deepEqual(codes({ body: `${GOOD_BODY}\n${hidden}` }), ["high-risk"], hidden);
  }
});

test("a keyword of a project policy is matched as written: a dot or a plus in it is not a pattern", () => {
  const policy: RiskPolicy = { labels: [], keywords: ["pay.ment", "c++", "a|b"], allowLabel: "ok" };
  assert.deepEqual(codes({ body: `${GOOD_BODY}\npayXment cc a` }, policy), []);
  for (const w of ["pay.ment", "c++", "a|b"]) assert.deepEqual(codes({ body: `${GOOD_BODY}\nuse ${w} now` }, policy), ["high-risk"], w);
});

test("findHighRisk says which label or word matched, and an empty policy never matches", () => {
  assert.equal(findHighRisk(ticketOf({ labels: ["Security"] }), DEFAULT_RISK_POLICY), "label security");
  assert.equal(findHighRisk(ticketOf({ title: "Change the Password rules" }), DEFAULT_RISK_POLICY), "word password");
  const empty: RiskPolicy = { labels: [], keywords: [], allowLabel: "ok" };
  assert.equal(findHighRisk(ticketOf({ title: "password", labels: ["security"] }), empty), undefined);
});

test("a dependency that is not of this project, or points at the ticket itself, is refused", () => {
  assert.deepEqual(codes({ body: `${GOOD_BODY}\nDepends on: #41` }), []);
  assert.deepEqual(codes({ body: `${GOOD_BODY}\nDepends on: other/repo#41` }), ["invalid-depends-on"]);
  assert.deepEqual(codes({ body: `${GOOD_BODY}\nDepends on: #42` }), ["invalid-depends-on"]);
});

test("conflicting or unknown type labels are refused", () => {
  assert.deepEqual(codes({ labels: ["type:bugfix", "type:docs"] }), ["invalid-type"]);
  assert.deepEqual(codes({ labels: ["type:wat"] }), ["invalid-type"]);
  assert.deepEqual(codes({ labels: ["type:bugfix"] }), []);
});

test("every reason is listed, in a fixed order, so one comment can name them all", () => {
  const r = codes({ title: "login .mcp.json", body: "x\nDepends on: soon", labels: ["type:a", "type:b"] });
  assert.deepEqual(r, ["missing-ac", "instruction-path", "high-risk", "invalid-depends-on", "invalid-type"]);
});

test("over the stated size only that one reason is given, and nothing else of the ticket is read", () => {
  const big = ticketOf({ title: "Edit .mcp.json for payment", body: "x".repeat(MAX_TICKET_BYTES + 1) });
  assert.deepEqual(runGate(big, parseTicket(big), DEFAULT_RISK_POLICY), [{ code: "ticket-too-large" }]);
});
