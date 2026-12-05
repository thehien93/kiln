/** Test helper: build tar streams by hand, including the hostile ones `git archive` itself would never write. */
export interface Member {
  name: string;
  type?: string;
  content?: string;
  link?: string;
  /** Written in the size field instead of the real length (a lying header). */
  size?: number;
}

function field(text: string, len: number): Buffer {
  const b = Buffer.alloc(len);
  b.write(text, 0, len, "utf8");
  return b;
}

export function header(m: Member): Buffer {
  const content = Buffer.from(m.content ?? "");
  const h = Buffer.alloc(512);
  field(m.name, 100).copy(h, 0);
  field("0000644\0", 8).copy(h, 100);
  field("0000000\0", 8).copy(h, 108);
  field("0000000\0", 8).copy(h, 116);
  field(`${(m.size ?? content.length).toString(8).padStart(11, "0")}\0`, 12).copy(h, 124);
  field("00000000000\0", 12).copy(h, 136);
  h.fill(0x20, 148, 156);
  h.write(m.type ?? "0", 156, "latin1");
  field(m.link ?? "", 100).copy(h, 157);
  field("ustar\0", 6).copy(h, 257);
  field("00", 2).copy(h, 263);
  const sum = h.reduce((a, b) => a + b, 0);
  field(`${sum.toString(8).padStart(6, "0")}\0 `, 8).copy(h, 148);
  return h;
}

export function pax(records: Record<string, string>): Buffer {
  const body = Buffer.concat(Object.entries(records).map(([k, v]) => {
    const rest = ` ${k}=${v}\n`;
    let len = Buffer.byteLength(rest) + 1;
    while (String(len).length + Buffer.byteLength(rest) !== len) len = String(len).length + Buffer.byteLength(rest);
    return Buffer.from(`${len}${rest}`);
  }));
  return Buffer.concat([header({ name: "pax", type: "x", content: body.toString() }), body, pad(body)]);
}

function pad(b: Buffer): Buffer {
  return Buffer.alloc((512 - (b.length % 512)) % 512);
}

export function tar(members: readonly (Member | Buffer)[]): Buffer {
  const parts: Buffer[] = [];
  for (const m of members) {
    if (Buffer.isBuffer(m)) { parts.push(m); continue; }
    const content = Buffer.from(m.content ?? "");
    parts.push(header(m), content, pad(content));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
