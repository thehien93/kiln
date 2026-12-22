import { ExportRejectedError } from "./errors.ts";
import { EXPORT_LISTING_BUDGET, listingBytes } from "./listing-budget.ts";

export interface TarLimits {
  /** Sum of the sizes of all file members. */
  maxBytes: number;
  maxEntries: number;
  /** The most that the integrity listing of this tree may print (estimated, see listing-budget.ts). Default `EXPORT_LISTING_BUDGET`. */
  maxListingBytes?: number;
}

export interface TarSummary {
  entries: number;
  bytes: number;
}

const BLOCK = 512;
const MAX_NAME = 4096;
/** NAME_MAX of the file systems involved: a longer component cannot be created at all. */
const MAX_COMPONENT = 255;

function cstr(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? len : end).toString("utf8");
}

function octal(buf: Buffer, start: number, len: number, what: string): number {
  if ((buf[start]! & 0x80) !== 0) throw new ExportRejectedError(`tar: ${what} uses a binary size field`);
  const text = cstr(buf, start, len).trim();
  if (!/^[0-7]*$/.test(text)) throw new ExportRejectedError(`tar: ${what} is not an octal number`);
  return text === "" ? 0 : parseInt(text, 8);
}

function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  return sum === octal(h, 148, 8, "checksum");
}

/** `path`, `linkpath` and `size` of a pax extended header. Other keys are ignored. */
function parsePax(data: Buffer): { path?: string; linkpath?: string; size?: number } {
  const out: { path?: string; linkpath?: string; size?: number } = {};
  let pos = 0;
  while (pos < data.length) {
    const sp = data.indexOf(0x20, pos);
    const len = Number(data.subarray(pos, sp === -1 ? pos : sp).toString("ascii"));
    if (sp === -1 || !Number.isInteger(len) || len < 1 || pos + len > data.length || data[pos + len - 1] !== 0x0a) {
      throw new ExportRejectedError("tar: malformed pax header");
    }
    const record = data.subarray(sp + 1, pos + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    const key = record.slice(0, eq);
    const value = record.slice(eq + 1);
    if (key === "path") out.path = value;
    else if (key === "linkpath") out.linkpath = value;
    else if (key === "size") {
      if (!/^\d{1,15}$/.test(value)) throw new ExportRejectedError("tar: bad pax size");
      out.size = Number(value);
    }
    pos += len;
  }
  return out;
}

function checkName(name: string): string[] {
  const shown = JSON.stringify(name.slice(0, 80));
  if (name.length === 0 || name.length > MAX_NAME) throw new ExportRejectedError(`tar: member name length is not acceptable: ${shown}`);
  if (name.includes("\0") || name.startsWith("/")) throw new ExportRejectedError(`tar: absolute or NUL path: ${shown}`);
  const parts = name.replace(/\/+$/, "").split("/");
  for (const p of parts) {
    if (Buffer.byteLength(p) > MAX_COMPONENT) throw new ExportRejectedError(`tar: a path component is longer than ${MAX_COMPONENT} bytes: ${shown}`);
    if (p === "" || p === "." || p === "..") throw new ExportRejectedError(`tar: path with an empty, . or .. component: ${shown}`);
    if (p.toLowerCase() === ".git") throw new ExportRejectedError(`tar: path with a .git component: ${shown}`);
  }
  return parts;
}

type Kind = "file" | "dir" | "link";
type Pax = { path?: string; linkpath?: string; size?: number };

interface Member {
  kind: Kind;
  /** The size of a symlink's target in bytes, for the estimate of the listing. */
  linkBytes?: number;
  path: string;
  parts: string[];
  size: number;
}

/** One ustar header, with the pax overrides that came before it. */
function readMember(h: Buffer, flag: string, pax: Pax): Member {
  const prefix = cstr(h, 345, 155);
  const raw = pax.path ?? (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
  const link = pax.linkpath ?? cstr(h, 157, 100);
  const kind: Kind | undefined = flag === "0" ? "file" : flag === "5" ? "dir" : flag === "2" ? "link" : undefined;
  if (kind === undefined) throw new ExportRejectedError(`tar: member type ${JSON.stringify(flag)} is not allowed (${JSON.stringify(raw.slice(0, 80))})`);
  const parts = checkName(raw);
  const path = parts.join("/");
  if (kind === "link" && (link.length === 0 || link.length > MAX_NAME || link.includes("\0"))) {
    throw new ExportRejectedError(`tar: symlink target is not acceptable: ${JSON.stringify(path.slice(0, 80))}`);
  }
  return { kind, ...(kind === "link" ? { linkBytes: Buffer.byteLength(link) } : {}), path, parts, size: kind === "file" ? (pax.size ?? octal(h, 124, 12, "size")) : 0 };
}

/** No duplicates, and nothing below a symlink or a file: later members could not be placed where the checks assumed. */
function register(seen: Map<string, Kind>, m: Member): void {
  if (seen.has(m.path)) throw new ExportRejectedError(`tar: duplicate path ${JSON.stringify(m.path.slice(0, 80))}`);
  for (let i = 1; i < m.parts.length; i++) {
    const parent = seen.get(m.parts.slice(0, i).join("/"));
    if (parent === "link" || parent === "file") throw new ExportRejectedError(`tar: ${JSON.stringify(m.path.slice(0, 80))} is below a ${parent}`);
  }
  seen.set(m.path, m.kind);
}

/**
 * Read-only check of the tar stream `git archive` made, before any container sees it. Nothing is extracted.
 * Accepts regular files, directories, symlinks and pax headers only. Refuses: hard links, devices, FIFOs,
 * absolute paths, `..`, any `.git` component, duplicate paths, a path below a symlink or a file, and
 * totals above the limits. Extraction itself still happens only in a container (see extractTree).
 */
export function checkTar(tar: Buffer, limits: TarLimits): TarSummary {
  const seen = new Map<string, Kind>();
  let pos = 0;
  let bytes = 0;
  let listing = 0;
  const maxListing = limits.maxListingBytes ?? EXPORT_LISTING_BUDGET;
  let pax: Pax = {};
  let zeroBlocks = 0;
  while (pos + BLOCK <= tar.length) {
    const h = tar.subarray(pos, pos + BLOCK);
    pos += BLOCK;
    if (h.every((b) => b === 0)) {
      if (++zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;
    if (!checksumOk(h)) throw new ExportRejectedError("tar: header checksum mismatch");
    const flag = String.fromCharCode(h[156] === 0 ? 0x30 : h[156]!);
    if (flag === "x" || flag === "g") {
      const size = octal(h, 124, 12, "size");
      if (size > 1024 * 1024 || pos + size > tar.length) throw new ExportRejectedError("tar: pax header is too large");
      if (flag === "x") pax = parsePax(tar.subarray(pos, pos + size));
      pos += Math.ceil(size / BLOCK) * BLOCK;
      continue;
    }
    const m = readMember(h, flag, pax);
    pax = {};
    register(seen, m);
    bytes += m.size;
    listing += listingBytes(Buffer.byteLength(m.path), m.linkBytes);
    if (seen.size > limits.maxEntries) throw new ExportRejectedError(`tar: more than ${limits.maxEntries} entries`);
    if (listing > maxListing) throw new ExportRejectedError(`tar: the names of the tree would make an integrity listing of more than ${maxListing} bytes (the sizes of all paths and symlink targets, as base64)`);
    if (bytes > limits.maxBytes) throw new ExportRejectedError(`tar: more than ${limits.maxBytes} bytes of file content`);
    if (pos + m.size > tar.length) throw new ExportRejectedError("tar: truncated member");
    pos += Math.ceil(m.size / BLOCK) * BLOCK;
  }
  if (zeroBlocks < 2) throw new ExportRejectedError("tar: no end marker");
  return { entries: seen.size, bytes };
}

const HOST_FAULT = /no space left|disk quota|input\/output error|read-only file system|cannot allocate|cannot fork|cannot write|resource temporarily unavailable|too many open files/i;

/**
 * Did GNU tar fail because of a member (a name it cannot create, a type it cannot place) rather than
 * because the host ran out of space or lost a process? Only tar's own fatal exit 2 with a complaint
 * that is not one of the host faults counts as content; every other exit (docker, signal, timeout) is not.
 */
export function tarFailureIsContent(exitCode: number | null, stderr: string): boolean {
  return exitCode === 2 && /^tar: /m.test(stderr) && !HOST_FAULT.test(stderr);
}
