import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { TransferError } from "./errors.ts";

export interface TransferLimits {
  /** Largest bundle file accepted, in bytes. */
  maxBundleBytes: number;
  /** Largest total size of all objects after inflating and applying deltas. Catches a tiny bundle that expands hugely. */
  maxExpandedBytes: number;
  maxObjects: number;
  /** Most new commits one bundle may add. */
  maxCommits: number;
  /** Time limit for each exec in the container and each git call on the host. */
  timeoutMs: number;
  /** How long to wait for the project git lock before failing with an infrastructure error. */
  lockTimeoutMs: number;
}

export const DEFAULT_LIMITS: Readonly<TransferLimits> = {
  maxBundleBytes: 64 * 1024 * 1024,
  maxExpandedBytes: 512 * 1024 * 1024,
  maxObjects: 200_000,
  maxCommits: 1000,
  timeoutMs: 120_000,
  lockTimeoutMs: 120_000,
};

export interface BundleHeader {
  prerequisites: string[];
  refs: Array<{ sha: string; ref: string }>;
  /** Offset of the first byte of the pack. */
  packOffset: number;
}

const MAX_HEADER_LINES = 1000;
const MAX_LINE_BYTES = 1024;
const SHA = /^[0-9a-f]{40}$/;
const malformed = (why: string): TransferError => new TransferError("BUNDLE_MALFORMED", `bundle is malformed: ${why}`);

/**
 * Strict parser for the text header of a bundle (v2 or v3, sha1 only). Anything it does not understand is
 * refused: the file comes from a container the agent controls.
 */
export function parseBundleHeader(buf: Buffer): BundleHeader {
  let pos = 0;
  const nextLine = (): string => {
    const end = buf.indexOf(0x0a, pos);
    if (end === -1 || end - pos > MAX_LINE_BYTES) throw malformed("header line missing or too long");
    const line = buf.toString("latin1", pos, end);
    pos = end + 1;
    return line;
  };
  const first = nextLine();
  const version = first === "# v2 git bundle" ? 2 : first === "# v3 git bundle" ? 3 : 0;
  if (version === 0) throw malformed("not a v2 or v3 git bundle");
  const prerequisites: string[] = [];
  const refs: BundleHeader["refs"] = [];
  for (let lines = 0; lines < MAX_HEADER_LINES; lines++) {
    const line = nextLine();
    if (line === "") return { prerequisites, refs, packOffset: pos };
    if (line.startsWith("@")) {
      if (version !== 3 || line !== "@object-format=sha1") throw malformed("unsupported bundle capability");
    } else if (line.startsWith("-")) {
      const sha = line.slice(1, 41);
      if (!SHA.test(sha) || (line.length > 41 && line[41] !== " ")) throw malformed("bad prerequisite line");
      prerequisites.push(sha);
    } else {
      const sha = line.slice(0, 40);
      if (!SHA.test(sha) || line[40] !== " " || line.length === 41) throw malformed("bad ref line");
      const ref = line.slice(41);
      if (!/^[\x21-\x7e]+$/.test(ref)) throw malformed("ref name has an unexpected character");
      refs.push({ sha, ref });
    }
  }
  throw malformed("too many header lines");
}

interface PackStats {
  objects: number;
  expandedBytes: number;
}

function readSizeVarint(data: Buffer, at: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let p = at;
  for (;;) {
    const b = data[p++];
    if (b === undefined || shift > 42) throw malformed("bad size field in delta");
    value += (b & 0x7f) * 2 ** shift;
    shift += 7;
    if ((b & 0x80) === 0) return { value, next: p };
  }
}

/** Type, declared size and the offset where the zlib data starts (after a delta's base reference). */
function readObjectHeader(buf: Buffer, at: number, end: number): { type: number; size: number; next: number } {
  let p = at;
  if (p >= end) throw malformed("pack is truncated");
  let c = buf[p++]!;
  const type = (c >> 4) & 7;
  let size = c & 15;
  let shift = 4;
  while (c & 0x80) {
    if (p >= end || shift > 42) throw malformed("bad object header");
    c = buf[p++]!;
    size += (c & 0x7f) * 2 ** shift;
    shift += 7;
  }
  if (type === 6) {
    do { if (p >= end) throw malformed("bad delta offset"); } while (buf[p++]! & 0x80);
  } else if (type === 7) {
    p += 20;
  } else if (type < 1 || type > 4) {
    throw malformed("unknown object type");
  }
  return { type, size, next: p };
}

/**
 * Walk the pack without trusting it: check the trailer checksum, and add up the size every object (and every
 * delta result) declares BEFORE inflating it, so a few KB of zlib or delta data cannot make us (or git) build
 * gigabytes. Each inflate is capped at its declared size. The sum of declared sizes bounds the work git does later.
 */
export function checkPack(buf: Buffer, offset: number, limits: Pick<TransferLimits, "maxExpandedBytes" | "maxObjects">): PackStats {
  if (buf.length - offset < 32) throw malformed("pack is truncated");
  if (buf.toString("latin1", offset, offset + 4) !== "PACK") throw malformed("no pack after the header");
  const version = buf.readUInt32BE(offset + 4);
  if (version !== 2 && version !== 3) throw malformed("unsupported pack version");
  const count = buf.readUInt32BE(offset + 8);
  if (count > limits.maxObjects) throw new TransferError("BUNDLE_EXPANSION", `pack declares ${count} objects (limit ${limits.maxObjects})`);
  const end = buf.length - 20;
  let p = offset + 12;
  let declared = 0;
  let expanded = 0;
  const addDeclared = (n: number): void => {
    declared += n;
    if (declared > limits.maxExpandedBytes) throw new TransferError("BUNDLE_EXPANSION", `objects declare more than ${limits.maxExpandedBytes} bytes`);
  };
  for (let i = 0; i < count; i++) {
    const h = readObjectHeader(buf, p, end);
    const { type, size } = h;
    p = h.next;
    addDeclared(size);
    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      inflated = inflateSync(buf.subarray(p, end), { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as typeof inflated;
    } catch {
      throw malformed("object data does not inflate to its declared size");
    }
    if (inflated.buffer.length !== size) throw malformed("object size differs from its header");
    p += inflated.engine.bytesWritten;
    if (type === 6 || type === 7) {
      const base = readSizeVarint(inflated.buffer, 0);
      const result = readSizeVarint(inflated.buffer, base.next);
      addDeclared(result.value);
      expanded += result.value;
    } else {
      expanded += size;
    }
  }
  if (p !== end) throw malformed("pack has bytes after its last object");
  const sum = createHash("sha1").update(buf.subarray(offset, end)).digest();
  if (!sum.equals(buf.subarray(end))) throw malformed("pack checksum does not match");
  return { objects: count, expandedBytes: expanded };
}
