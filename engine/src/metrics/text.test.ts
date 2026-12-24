import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanText, markdownText, MAX_TEXT } from "./text.ts";

test("cleanText removes colors, cursor moves, OSC titles and links, and 8-bit CSI", () => {
  assert.equal(cleanText("\u001b[31mred\u001b[0m"), "red");
  assert.equal(cleanText("a\u001b[2J\u001b[Hb"), "ab");
  assert.equal(cleanText("\u001b]0;pwned\u0007title"), "title");
  assert.equal(cleanText("x\u009b2Jy"), "xy");
  assert.equal(cleanText("a\u0000b\u007fc\u0008d"), "abcd");
});

test("cleanText turns line breaks and tabs into spaces so a value cannot forge another line", () => {
  assert.equal(cleanText("one\ntwo\r\nthree\tfour"), "one two three four");
  assert.equal(cleanText("a\u2028b"), "ab");
});

test("cleanText cuts long text with the shared marker and removes bidi overrides", () => {
  assert.equal(cleanText("a\u202eb"), "ab");
  assert.equal(cleanText("x".repeat(MAX_TEXT)), "x".repeat(MAX_TEXT));
  assert.equal(cleanText("x".repeat(MAX_TEXT + 1)), `${"x".repeat(MAX_TEXT)} [truncated]`);
  assert.equal(cleanText("x".repeat(500), 10), "xxxxxxxxxx [truncated]");
});

test("markdownText escapes characters markdown would interpret", () => {
  assert.equal(markdownText("a|b `c` <d> [e](f)"), "a\\|b \\`c\\` \\<d\\> \\[e\\]\\(f\\)");
});
