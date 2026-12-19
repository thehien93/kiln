import assert from "node:assert/strict";
import { test } from "node:test";
import { labelOf, pathToken } from "./diff-paths.ts";

// The label of a name is injective and reads back to the same bytes (L67): one name, one label; two names never share one.
const NAMES: Buffer[] = [
  Buffer.from("x\n"), Buffer.from('"x\\n"'), Buffer.from('"x"'), Buffer.from("x"), Buffer.from("é"), Buffer.from("\\303\\251"),
  Buffer.from('"a\\342\\200\\250b"'), Buffer.from("a\u2028b"), Buffer.from("trail"), Buffer.from("trail "), Buffer.from(" lead"), Buffer.from("a b"),
  Buffer.from("a\tb"), Buffer.from("a\\tb"), Buffer.from("a\rb"), Buffer.from("a\\rb"), Buffer.from([0xff]), Buffer.from("\\377"), Buffer.from([0xfe]),
  Buffer.from([0xc3]), Buffer.from("é", "latin1"), Buffer.from("a\u2029b"), Buffer.from("a\u0085b"), Buffer.from("\u202ex"), Buffer.from("a\u200bb"),
  Buffer.from("q\"uote"), Buffer.from("q\\uote"), Buffer.from("\\"), Buffer.from('"'), Buffer.from('""'), Buffer.from("\u00a0x"), Buffer.from("x\u3000"),
  Buffer.from([0x7f]), Buffer.from("\\177"), Buffer.from("a\x01b"), Buffer.from("\\001"), Buffer.from("𝒜"), Buffer.from("\ufeffx"),
];

test("B3: every awkward name has its own label", () => {
  const labels = NAMES.map((n) => labelOf(n));
  assert.equal(new Set(labels).size, NAMES.length, JSON.stringify(labels));
  assert.equal(new Set(NAMES.map((n) => n.toString("latin1"))).size, NAMES.length, "the list itself holds no repeat");
});

test("B3: a label reads back to the original bytes", () => {
  for (const n of NAMES) {
    const label = labelOf(n);
    const back = label.startsWith('"') ? pathToken(label) : Buffer.from(label, "utf8");
    assert.ok(back !== undefined && Buffer.compare(back, n) === 0, `${JSON.stringify(n.toString("latin1"))} -> ${label}`);
  }
});

test("B3: a label is one line and a raw label never starts with a quote", () => {
  for (const n of NAMES) {
    const label = labelOf(n);
    assert.ok(!/[\n\r\u2028\u2029\u0085]/.test(label), label);
    if (!label.startsWith('"')) assert.ok(!/["\\]/.test(label) && label === label.trim(), label);
  }
});

test("B3: plain names stay raw", () => {
  for (const [name, label] of [["x", "x"], ["a b/c.txt", "a b/c.txt"], ["é.txt", "é.txt"], ["𝒜", "𝒜"], ["src/a-b_c.ts", "src/a-b_c.ts"]] as const) assert.equal(labelOf(Buffer.from(name)), label);
  assert.equal(labelOf(Buffer.from('"x"')), '"\\"x\\""');
  assert.equal(labelOf(Buffer.from("x\n")), '"x\\n"');
  assert.equal(labelOf(Buffer.from('"x\\n"')), '"\\"x\\\\n\\""');
});
