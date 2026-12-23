import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { NOTE_SECTION_MAX, NOTES_SHOWN, brief, noteSection, reasonWithNotes, resultWithNotes } from "./report.ts";
import { show, showCapped } from "./show.ts";

describe("the notes of a run (B3): what the engine did stands first and is never cut", () => {
  test("noteSection: none, one, the shown two, and the count of the rest (literal numbers)", () => {
    assert.equal(NOTES_SHOWN, 2);
    assert.equal(noteSection([], 0), "");
    assert.equal(noteSection(["a"], 1), "a");
    assert.equal(noteSection(["a", "b"], 2), "a; b");
    assert.equal(noteSection(["a", "b", "c"], 3), "a; b and 1 more");
    assert.equal(noteSection(["a", "b", "c"], 30), "a; b and 28 more", "the total counts names that have no line");
  });
  test("a section of hostile names never goes over NOTE_SECTION_MAX, so the first 300 characters of the reason hold it whole and part of the free text", () => {
    assert.equal(NOTE_SECTION_MAX, 260);
    const hostile = ["\u0000".repeat(500), "\u202e".repeat(500), "x".repeat(500), "\n".repeat(500)];
    for (const name of hostile) {
      const line = `graded as absent: ${showCapped(name, 40, 44)} -> ${showCapped(name, 40, 44)}`;
      const s = noteSection([line, line, line], 99);
      assert.ok(s.length <= NOTE_SECTION_MAX, `${s.length} for ${JSON.stringify(name.slice(0, 1))}`);
      assert.ok(!/[\u0000-\u001f\u202e]/.test(s), "escaped like show()");
      assert.ok(reasonWithNotes("free text", s).slice(0, 300).startsWith(s));
    }
  });
  test("showCapped is show() cut at the cap; the same escapes as show", () => {
    assert.equal(showCapped("a\u0007b", 40, 44), show("a\u0007b"));
    assert.equal(showCapped("x".repeat(100), 100, 44).length, 44);
    assert.ok(showCapped("x".repeat(100), 100, 44).endsWith("\u2026"));
  });
  test("the brief carries the notes: engine-written result and a valid failing verify.json alike; the free text is cut, not the notes", () => {
    const section = "graded as absent: \"a\" -> \"/b\"";
    const evidence = { state: "valid" as const, result: { passed: false, tiers: [{ tier: "V1" as const, status: "fail" as const, summary: "z".repeat(5000) }, { tier: "V2" as const, status: "pass" as const }] }, sha256: "x", bytes: 1 };
    const withEvidence = brief(false, "r", evidence as never, section)!;
    assert.ok(withEvidence.tiers[0]!.summary!.startsWith(`${section} | zzz`));
    assert.equal(withEvidence.tiers[0]!.summary!.length, 3900);
    assert.equal(withEvidence.tiers[1]!.tier, "V2");
    assert.equal(brief(false, "r", evidence as never)!.tiers[0]!.summary!.length, 5000, "without notes the result is the evidence as it is");
    assert.ok(brief(false, `${section} | boom`, { state: "not_collected" }, section)!.tiers[0]!.summary!.startsWith(section));
    assert.equal(brief(true, "r", evidence as never, section), null);
    assert.deepEqual(resultWithNotes({ passed: false, tiers: [] }, section), { passed: false, tiers: [] });
  });
});
