export type LineItem =
  | { kind: "line"; text: string }
  | { kind: "oversized"; bytes: number }
  | { kind: "invalid_utf8" }
  /** The stream ended without a newline: may be a complete JSON object or a cut one. */
  | { kind: "unterminated"; text: string };

/** Splits a byte stream into UTF-8 lines. A line over the cap is dropped, never buffered whole. */
export class LineSplitter {
  readonly #max: number;
  #parts: Buffer[] = [];
  #size = 0;
  #discarding = false;

  constructor(maxLineBytes: number) {
    this.#max = maxLineBytes;
  }

  push(chunk: Uint8Array): LineItem[] {
    const out: LineItem[] = [];
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      this.#append(chunk.subarray(start, nl === -1 ? chunk.length : nl));
      if (nl === -1) break;
      const item = this.#finish(false);
      if (item !== undefined) out.push(item);
      start = nl + 1;
    }
    return out;
  }

  end(): LineItem | undefined {
    return this.#finish(true);
  }

  #append(part: Uint8Array): void {
    this.#size += part.length;
    if (this.#discarding) return;
    if (this.#size > this.#max) {
      this.#discarding = true;
      this.#parts = [];
      return;
    }
    if (part.length > 0) this.#parts.push(Buffer.from(part));
  }

  #finish(atEnd: boolean): LineItem | undefined {
    const size = this.#size;
    const parts = this.#parts;
    const discarding = this.#discarding;
    this.#parts = [];
    this.#size = 0;
    this.#discarding = false;
    if (discarding) return { kind: "oversized", bytes: size };
    if (size === 0) return undefined;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
    } catch {
      return { kind: "invalid_utf8" };
    }
    if (text.endsWith("\r")) text = text.slice(0, -1);
    if (text.trim() === "") return undefined;
    return atEnd ? { kind: "unterminated", text } : { kind: "line", text };
  }
}
