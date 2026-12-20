import { GitError } from "./errors.ts";

type Env = Readonly<Record<string, string>> | undefined;

// Per-call env is an allowlist: what a token push or a dated commit needs, nothing else.
const ALLOWED_ENV = new Set([
  "GIT_ASKPASS", "GIT_SSH_COMMAND", "GIT_CONFIG_COUNT",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_DATE",
]);
const KILN_ENV_RE = /^KILN_[A-Z0-9_]+$/;
const CONFIG_ENTRY_RE = /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/;
// The only config a caller may inject through GIT_CONFIG_KEY_n: an HTTP auth header.
const EXTRA_HEADER_KEY_RE = /^http(\.[^\s=]+)?\.extraheader$/i;
const MAX_CONFIG_ENTRIES = 8;
const MIN_SECRET_LENGTH = 6;
const MIN_DERIVED_LENGTH = 8;

function invalid(message: string): GitError {
  return new GitError("INVALID_ARGUMENT", message);
}

/** Throws unless every name is allowed. Only names are ever put in a message, never values. */
export function checkExtraEnv(extra: Env): void {
  if (!extra) return;
  let count = 0;
  const indexes = new Set<string>();
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value !== "string" || value.includes("\0")) throw invalid(`invalid env value for ${key.slice(0, 40)}`);
    const entry = CONFIG_ENTRY_RE.exec(key);
    if (entry) {
      indexes.add(entry[2]!);
      if (entry[1] === "KEY" && !EXTRA_HEADER_KEY_RE.test(value)) {
        throw invalid("GIT_CONFIG_KEY_n may only name an http extraHeader");
      }
    } else if (key === "GIT_CONFIG_COUNT") {
      if (!/^\d+$/.test(value) || Number(value) > MAX_CONFIG_ENTRIES) throw invalid("invalid GIT_CONFIG_COUNT");
      count = Number(value);
    } else if (!ALLOWED_ENV.has(key) && !KILN_ENV_RE.test(key)) {
      throw invalid(`env name not allowed: ${key.slice(0, 40)}`);
    }
  }
  const pairs = Object.keys(extra).filter((k) => CONFIG_ENTRY_RE.test(k)).length;
  if (pairs !== count * 2 || [...indexes].some((i) => Number(i) >= count)) {
    throw invalid("GIT_CONFIG_COUNT does not match GIT_CONFIG_KEY_n/VALUE_n");
  }
}

/** First non-option argument, skipping `-c <kv>` pairs. */
export function subcommandOf(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-c") { i++; continue; }
    if (!a.startsWith("-")) return a.slice(0, 40);
  }
  return "(none)";
}

function base64Chunks(secret: string): string[] {
  const out: string[] = [];
  const n = Buffer.byteLength(secret);
  for (let off = 0; off < 3; off++) {
    const full = Buffer.concat([Buffer.alloc(off), Buffer.from(secret)]).toString("base64");
    // Keep only characters that depend on secret bytes alone, whatever surrounds them.
    const chunk = full.slice(Math.ceil((8 * off) / 6), Math.floor((8 * (off + n)) / 6));
    if (chunk.length >= MIN_DERIVED_LENGTH) out.push(chunk, chunk.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return out;
}

const HEADER_VALUE_RE = /^[^:\s]+:\s*(Basic|Bearer|token)\s+(\S+)\s*$/i;

/** The secrets inside one env value. A whole auth header also yields its credential and, for Basic, the decoded token. */
function secretsIn(value: string): string[] {
  const out = [value];
  const header = HEADER_VALUE_RE.exec(value);
  if (!header) return out;
  const credential = header[2]!;
  out.push(credential);
  if (header[1]!.toLowerCase() === "basic") {
    const decoded = Buffer.from(credential, "base64").toString("utf8");
    out.push(decoded);
    const colon = decoded.indexOf(":");
    if (colon >= 0) out.push(decoded.slice(colon + 1));
  }
  return out;
}

/** The shortest start of a secret that is masked when a line stops inside the secret. */
const MIN_CUT_LENGTH = 8;
/** The shortest part of a secret that is masked anywhere. Shorter parts would match ordinary text. */
const MIN_PART_LENGTH = 16;
/** Per-call env that holds no secret: the whole value is masked, parts of a name, a date or a path are not. */
const PLAIN_ENV_RE = /^GIT_(AUTHOR|COMMITTER)_|^GIT_(ASKPASS|SSH_COMMAND|CONFIG_COUNT)$|^GIT_CONFIG_KEY_/;

function maskParts(text: string, parts: ReadonlySet<string>, mark: string): string {
  let out = "";
  let done = 0;
  for (let i = 0; i + MIN_PART_LENGTH <= text.length; i++) {
    if (!parts.has(text.slice(i, i + MIN_PART_LENGTH))) continue;
    if (i > done || out === "") out += `${text.slice(done, i)}${mark}`;
    done = i + MIN_PART_LENGTH;
  }
  return out + text.slice(done);
}

function maskLineEnd(line: string, forms: readonly string[], mark: string): string {
  let cut = line.length;
  for (const form of forms) {
    const start = form.slice(0, MIN_CUT_LENGTH);
    for (let i = line.indexOf(start, Math.max(0, line.length - form.length)); i >= 0 && i < cut; i = line.indexOf(start, i + 1)) {
      if (form.startsWith(line.slice(i))) cut = i;
    }
  }
  return cut === line.length ? line : `${line.slice(0, cut)}${mark}`;
}

/**
 * Masks what is left of a secret that was cut or split before it reached us: git cuts its own messages at 4096 characters and
 * puts `remote: ` before each line, and a search for the whole value finds neither. `forms` are the spellings of the secrets.
 */
export function makePartMasker(forms: readonly string[], mark = "***"): (text: string) => string {
  const long = forms.filter((f) => f.length >= MIN_CUT_LENGTH);
  let parts: Set<string> | undefined;
  return (text) => {
    if (long.length === 0 || text === "") return text;
    if (parts === undefined) {
      parts = new Set();
      for (const f of long) for (let i = 0; i + MIN_PART_LENGTH <= f.length; i++) parts.add(f.slice(i, i + MIN_PART_LENGTH));
    }
    return maskParts(text, parts, mark).replace(/[^\r\n]+/g, (line) => maskLineEnd(line, long, mark));
  };
}

/** Replaces each per-call env value, and its base64 and percent-encoded forms, with `***`. A header value also hides its bare token. */
export function makeRedactor(extra: Env): (s: string) => string {
  const forms = new Set<string>();
  const secretForms = new Set<string>();
  for (const [name, v] of Object.entries(extra ?? {})) {
    // The words of a header are no secret: in part, only its credential counts.
    const whole = HEADER_VALUE_RE.test(v) ? v : undefined;
    for (const secret of secretsIn(v)) {
      if (secret.length < MIN_SECRET_LENGTH) continue;
      for (const f of [secret, encodeURIComponent(secret), encodeURIComponent(secret).toLowerCase(), ...base64Chunks(secret)]) {
        forms.add(f);
        if (secret !== whole && !PLAIN_ENV_RE.test(name)) secretForms.add(f);
      }
    }
  }
  const maskPart = makePartMasker([...secretForms]);
  const ordered = [...forms].filter((f) => f.length > 0).sort((a, b) => b.length - a.length);
  return (text) => {
    // The lookbehind keeps it linear: without it every character of a long word starts a new search.
    let out = text.replace(/((?<!\w)\w+:\/\/)[^/@\s]*@/g, "$1***@").replace(/\b(Basic|Bearer) [A-Za-z0-9+/=_-]+/gi, "$1 ***");
    for (const f of ordered) out = out.split(f).join("***");
    return maskPart(out);
  };
}
