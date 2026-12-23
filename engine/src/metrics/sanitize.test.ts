import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanText, markdownText, MAX_TEXT } from "./sanitize.ts";

test("cleanText removes colors, cursor moves, OSC titles and links, and 8-bit CSI", () => {
  assert.equal(cleanText("\u001b[31mred\u001b[0m"), "red");
  assert.equal(cleanText("a\u001b[2J\u001b[Hb"), "ab");
  assert.equal(cleanText("\u001b]0;pwned\u0007title"), "title");
  assert.equal(cleanText("\u001b]8;;http://evil\u001b\\link\u001b]8;;\u001b\\"), "link");
  assert.equal(cleanText("x\u009b2Jy"), "xy");
  assert.equal(cleanText("\u001bPdevice\u001b\\ok"), "ok");
  assert.equal(cleanText("a\u0000b\u007fc\u0008d"), "abcd");
});

test("cleanText turns line breaks into spaces so a value cannot forge another line", () => {
  assert.equal(cleanText("one\ntwo\r\nthree\tfour"), "one two  three four");
});

test("cleanText removes bidi overrides and cuts long text", () => {
  assert.equal(cleanText("a\u202eb"), "ab");
  const long = cleanText("x".repeat(MAX_TEXT + 50));
  assert.equal(long, `${"x".repeat(MAX_TEXT)}...`);
  assert.equal(cleanText("x".repeat(500), 10), "xxxxxxxxxx...");
});

test("an unterminated escape sequence does not leak the escape byte", () => {
  assert.ok(!cleanText("a\u001b").includes("\u001b"));
  assert.ok(!cleanText("a\u001b[").includes("\u001b"));
  assert.ok(!cleanText("a\u001b]0;never ends").includes("\u001b"));
});

test("markdownText escapes characters markdown would interpret", () => {
  assert.equal(markdownText("a|b `c` <d> [e](f)"), "a\\|b \\`c\\` \\<d\\> \\[e\\]\\(f\\)");
});
