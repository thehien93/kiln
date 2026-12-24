import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitize } from "./fence.ts";

const E = "\u001b";

test("sanitize removes a string sequence together with its content, in 7-bit and 8-bit form", () => {
  assert.equal(sanitize(`a${E}]0;pwned\u0007b`), "ab");
  assert.equal(sanitize(`a${E}]8;;http://evil${E}\\link${E}]8;;${E}\\`), "alink");
  assert.equal(sanitize(`a${E}Pdevice control${E}\\b`), "ab");
  assert.equal(sanitize(`a${E}_app command${E}\\b`), "ab");
  assert.equal(sanitize(`a${E}^privacy${E}\\b`), "ab");
  assert.equal(sanitize(`a${E}Xstring${E}\\b`), "ab");
  assert.equal(sanitize("a\u009d0;pwned\u0007b"), "ab");
  assert.equal(sanitize("a\u0090device\u009cb"), "ab");
  assert.equal(sanitize("a\u009fapp\u009cb"), "ab");
});

test("sanitize removes an 8-bit CSI with its parameters, not only the introducer", () => {
  assert.equal(sanitize("x\u009b2Jy"), "xy");
  assert.equal(sanitize("x\u009b31;1my"), "xy");
});

test("an unterminated string sequence does not leave the escape character", () => {
  assert.equal(sanitize(`a${E}]0;never ends`), "a");
  assert.equal(sanitize(`a${E}Pnever ends`), "a");
  assert.ok(!sanitize(`a${E}`).includes(E));
});

test("text next to a sequence is kept", () => {
  assert.equal(sanitize(`${E}[31mred${E}[0m and plain`), "red and plain");
  assert.equal(sanitize("2J and 0;title stay"), "2J and 0;title stay");
});

const cp = (n: number): string => String.fromCodePoint(n);

test("every bidi control, zero-width and separator character is removed, and the characters next to each range stay", () => {
  const removed = [0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x2065, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff];
  for (const n of removed) assert.equal(sanitize(`a${cp(n)}b`), "ab", `U+${n.toString(16)}`);
  // the characters at both ends of the ranges that are not hidden
  for (const n of [0x200a, 0x2010, 0x202f, 0x205f, 0x206a, 0xfefe, 0x061d, 0x061b]) assert.equal(sanitize(`a${cp(n)}b`), `a${cp(n)}b`, `U+${n.toString(16)}`);
});
