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
  for (const [name, label] of [["x", "x"], ["a b/c.txt", "a b/c.txt"], ["src/a-b_c.ts", "src/a-b_c.ts"]] as const) assert.equal(labelOf(Buffer.from(name)), label);
  assert.equal(labelOf(Buffer.from('"x"')), '"\\"x\\""');
  assert.equal(labelOf(Buffer.from("x\n")), '"x\\n"');
  assert.equal(labelOf(Buffer.from('"x\\n"')), '"\\"x\\\\n\\""');
});

test("#102: every name with a non-ASCII character is shown quoted, never raw", () => {
  const LOOKALIKES = ["\u00e9", "e\u0301", "a\u00a0b", "\u0430", "a", "\u3164", "\u2800", "\u034f", "\u200b", "\u202e", "\u2028", "\ufeff", "\u1680", "\u2003", "\u0131", "\u00ad"];
  const labels = LOOKALIKES.map((n) => labelOf(Buffer.from(n)));
  assert.equal(new Set(labels).size, LOOKALIKES.length, "no two look-alikes share a label");
  for (const [n, l] of LOOKALIKES.map((n, i) => [n, labels[i]!] as const)) {
    if (n === "a") assert.equal(l, "a");
    else assert.ok(l.startsWith('"') && /^[\x20-\x7e]*$/.test(l), `${JSON.stringify(n)} -> ${l}`);
  }
  for (const name of ["Nguy\u1ec5n V\u0103n A.txt", "\u65e5\u672c\u8a9e.md", "caf\u00e9/\u00fcber.ts"]) {
    const l = labelOf(Buffer.from(name));
    assert.ok(l.startsWith('"') && !/[^\x20-\x7e]/.test(l), l);
    assert.equal(pathToken(l)?.toString("utf8"), name, "the label decodes back to the name");
  }
});

test("#102: each byte decides: raw only for printable ASCII without quote and backslash, no space at the ends", () => {
  for (let b = 0; b < 256; b++) {
    const one = labelOf(Buffer.from([b]));
    const rawOk = b > 0x20 && b < 0x7f && b !== 0x22 && b !== 0x5c;
    assert.equal(!one.startsWith('"'), rawOk, `byte ${b}`);
    if (rawOk) assert.equal(one, String.fromCharCode(b));
    const inner = labelOf(Buffer.from([0x61, b, 0x62]));
    const innerRaw = b >= 0x20 && b < 0x7f && b !== 0x22 && b !== 0x5c;
    assert.equal(!inner.startsWith('"'), innerRaw, `byte ${b} inside a name`);
    for (const name of [[0x61, b], [b, 0x61], [0x61, 0x62, b], [b, 0x61, 0x62], [0x61, 0x62, 0x63, b]]) {
      const label = labelOf(Buffer.from(name));
      const first = name[0]!;
      const last = name[name.length - 1]!;
      const ok = name.every((x) => x >= 0x20 && x < 0x7f && x !== 0x22 && x !== 0x5c) && first !== 0x20 && last !== 0x20;
      assert.equal(!label.startsWith('"'), ok, `name ${JSON.stringify(name)}`);
    }
  }
  for (const n of [" x", "x ", " ", "  ", "x y", "a  b"]) assert.equal(labelOf(Buffer.from(n)).startsWith('"'), n.startsWith(" ") || n.endsWith(" "), JSON.stringify(n));
});
