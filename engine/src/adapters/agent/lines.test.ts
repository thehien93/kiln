import assert from "node:assert/strict";
import { test } from "node:test";
import { LineSplitter } from "./lines.ts";
import { makeRedactor } from "./redact.ts";

const b = (s: string) => Buffer.from(s);

test("lines split across chunks, CRLF is trimmed and blank lines are skipped", () => {
  const s = new LineSplitter(100);
  assert.deepEqual(s.push(b('{"a":1}\r\n{"b"')), [{ kind: "line", text: '{"a":1}' }]);
  assert.deepEqual(s.push(b(":2}\n\n")), [{ kind: "line", text: '{"b":2}' }]);
  assert.equal(s.end(), undefined);
});

test("a multi-byte character split across chunks decodes", () => {
  const s = new LineSplitter(100);
  const bytes = b("é\n");
  assert.deepEqual(s.push(bytes.subarray(0, 1)), []);
  assert.deepEqual(s.push(bytes.subarray(1)), [{ kind: "line", text: "é" }]);
});

test("an oversized line is dropped without buffering it, and the next line is fine", () => {
  const s = new LineSplitter(10);
  const items = [...s.push(b("x".repeat(50))), ...s.push(b("y".repeat(50) + "\nok\n"))];
  assert.deepEqual(items, [{ kind: "oversized", bytes: 100 }, { kind: "line", text: "ok" }]);
});

test("invalid UTF-8 is reported, not thrown", () => {
  const s = new LineSplitter(100);
  assert.deepEqual(s.push(Buffer.from([0x61, 0xff, 0x0a])), [{ kind: "invalid_utf8" }]);
});

test("a last line without newline comes back as unterminated", () => {
  const s = new LineSplitter(100);
  s.push(b('{"a":'));
  assert.deepEqual(s.end(), { kind: "unterminated", text: '{"a":' });
});

test("the redactor removes secret-named values and long tokens but not short ordinary values", () => {
  const r = makeRedactor({ ANTHROPIC_API_KEY: "abcd1234", HOME: "/home/kiln", PORT: "3000", OTHER: "a".repeat(24) });
  assert.equal(r("k=abcd1234 home=/home/kiln port=3000 " + "a".repeat(24)), "k=[redacted] home=/home/kiln port=3000 [redacted]");
});
