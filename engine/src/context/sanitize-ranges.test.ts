import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitize } from "./fence.ts";

const cp = (n: number): string => String.fromCodePoint(n);

// Pins the ranges of HIDDEN_RANGES in fence.ts, bound by bound: a range moved by one code point turns this red.
test("every bidi control, zero-width and separator character is removed, and the characters next to each range stay", () => {
  const removed = [0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x2065, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff];
  for (const n of removed) assert.equal(sanitize(`a${cp(n)}b`), "ab", `U+${n.toString(16)}`);
  // the characters at both ends of the ranges that are not hidden
  for (const n of [0x200a, 0x2010, 0x202f, 0x205f, 0x206a, 0xfefe, 0x061d, 0x061b]) assert.equal(sanitize(`a${cp(n)}b`), `a${cp(n)}b`, `U+${n.toString(16)}`);
});
