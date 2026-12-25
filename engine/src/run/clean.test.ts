import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanFor } from "./clean.ts";

const SECRET = "k-0123456789abcdef";
const d = { agentEnv: { MODEL_KEY: SECRET } };
const INVISIBLE = [0x00, 0x07, 0x08, 0x0b, 0x1f, 0x7f, 0x9f, 0xad, 0x61c, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0xfeff, 0xe0001, 0xe007f];

test("a secret split by any invisible character is redacted whole: sanitize runs before redact", () => {
  for (const cp of INVISIBLE) {
    const split = `${SECRET.slice(0, 6)}${String.fromCodePoint(cp)}${SECRET.slice(6)}`;
    const out = cleanFor(d, `before ${split} after`, 500);
    assert.doesNotMatch(out, /0123|k-01|6789|abcdef/, `U+${cp.toString(16)} left part of the secret: ${JSON.stringify(out)}`);
    assert.match(out, /before .* after/);
  }
});

test("a secret split by a terminal escape sequence is redacted whole", () => {
  const out = cleanFor(d, `x ${SECRET.slice(0, 5)}\u001b[31m${SECRET.slice(5)} y`, 500);
  assert.doesNotMatch(out, /0123|k-012|6789|abcdef/);
});

test("the cut is in UTF-8 bytes at a character boundary and comes after the redaction", () => {
  const out = cleanFor(d, `${"é".repeat(10)}`, 7);
  assert.equal(Buffer.byteLength(out) <= 7, true);
  assert.equal(out, "ééé");
  const cutSecret = cleanFor(d, `${"a".repeat(10)} ${SECRET}`, 14);
  assert.doesNotMatch(cutSecret, /k-0|0123/, "a secret that the cut would have split is redacted before the cut");
});

test("oneLine folds white space", () => {
  assert.equal(cleanFor(d, "a\n\n  b\t c", 100, true), "a b c");
});
