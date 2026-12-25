import { isDeepStrictEqual } from "node:util";
import { isScalar, parseAllDocuments, visit } from "yaml";
import { satisfies } from "./oops-range.ts";

/**
 * The one lockfile format the oops run may change: `pnpm-lock.yaml`. It is parsed before and after and ONLY what is known to be
 * safe is accepted (an allowlist; any other format is refused and a person looks). A package entry that is new must hold only a
 * registry resolution (`integrity`), an entry that was there must not change at all, and nothing outside the known fields moves.
 */
const INTEGRITY = /^sha(?:512|384|256|1)-[A-Za-z0-9+/]{20,}={0,2}$/;
const NAME = "(?:@[a-z0-9._~-]+/)?[a-z0-9._~-]+";
const SEMVER = "\\d{1,9}\\.\\d{1,9}\\.\\d{1,9}(?:-[0-9A-Za-z.-]{1,40})?(?:\\+[0-9A-Za-z.-]{1,40})?";
const PEERS = "(?:\\([A-Za-z0-9@/._~+()-]{1,300}\\))*";
const PKG_KEY = new RegExp(`^${NAME}@${SEMVER}${PEERS}$`);
/** A version of a package in the lockfile: no `name@` prefix (that is an alias to another package), so a dependency is always the package it is named after. */
const DEP_VALUE = new RegExp(`^${SEMVER}${PEERS}$`);
const SPECIFIER = /^[\^~]?\d{1,9}(?:\.\d{1,9}){0,2}(?:-[0-9A-Za-z.-]{1,40})?$/;
const RANGE = /^[0-9A-Za-z.\-+^~<>=|* ]{1,100}$/;
const PACKAGE_FIELDS = new Set(["resolution", "engines", "cpu", "os", "libc", "deprecated", "hasBin", "peerDependencies", "peerDependenciesMeta"]);
const SNAPSHOT_FIELDS = new Set(["dependencies", "optionalDependencies", "transitivePeerDependencies", "optional"]);
const IMPORTER_DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];
const MAPS = new Set(["importers", "packages", "snapshots"]);
/** Bounds: more entries than this in one map, more projects, or more new packages in one run is refused (a person looks). */
export const OOPS_MAX_ENTRIES = 30_000;
export const OOPS_MAX_IMPORTERS = 1_000;
export const OOPS_MAX_ADDED = 2_000;
/** How many added or changed packages are listed for the person who reads the event. */
export const OOPS_LIST_MAX = 100;

/** The plain value of a document; typed by what is used, so the library's `any` does not leak. */
const valueOf = (d: { toJS(o: { maxAliasCount: number }): unknown }): unknown => d.toJS({ maxAliasCount: 0 });

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const plain = (v: unknown, re: RegExp): boolean => typeof v === "string" && re.test(v);
const sorted = (o: Obj): string[] => Object.keys(o).sort();

/** One document, no anchor, alias, tag, duplicate key, error or warning. Undefined with the reason when it is anything else. */
function load(buf: Buffer): Obj | string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return "it is not valid UTF-8";
  }
  try {
    const docs = parseAllDocuments(text, { uniqueKeys: false }); // the library's own duplicate check is quadratic: it is done below, linearly
    const doc = docs[0];
    if (docs.length !== 1 || doc === undefined) return "it does not hold exactly one YAML document";
    if (doc.errors.length > 0 || doc.warnings.length > 0) return "it has a YAML error or a warning";
    let odd: string | undefined;
    const mark = (n: { anchor?: string; tag?: string }): void => { if (n.anchor !== undefined) odd = "an anchor"; if (n.tag !== undefined) odd = "a tag"; };
    visit(doc, {
      Alias() { odd = "an alias"; },
      Node(_k, n) { mark(n); },
      Map(_k, m) { // a specific visitor replaces `Node` for maps
        mark(m);
        const seen = new Set<unknown>();
        for (const pair of m.items) {
          if (!isScalar(pair.key)) odd = "a key that is not a scalar";
          else if (seen.has(pair.key.value)) odd = "a duplicate key";
          else seen.add(pair.key.value);
        }
      },
    });
    if (odd !== undefined) return `it has ${odd}`;
    const v = valueOf(doc);
    return isObj(v) ? v : "it is not a mapping";
  } catch (e) {
    return e instanceof RangeError ? "it is nested too deep" : "it cannot be parsed";
  }
}

const newPackage = (e: unknown): boolean => {
  if (!isObj(e) || !Object.keys(e).every((k) => PACKAGE_FIELDS.has(k))) return false;
  const r = e["resolution"];
  if (!isObj(r) || sorted(r).join() !== "integrity" || !plain(r["integrity"], INTEGRITY)) return false;
  for (const f of ["peerDependencies", "engines"]) {
    const m = e[f];
    if (m !== undefined && !(isObj(m) && Object.entries(m).every(([k, v]) => plain(k, new RegExp(`^${NAME}$|^node$|^npm$`)) && plain(v, RANGE)))) return false;
  }
  for (const f of ["cpu", "os", "libc"]) {
    const m = e[f];
    if (m !== undefined && !(Array.isArray(m) && m.every((x) => plain(x, /^!?[a-z0-9_-]{1,20}$/)))) return false;
  }
  if (e["hasBin"] !== undefined && typeof e["hasBin"] !== "boolean") return false;
  if (e["deprecated"] !== undefined && typeof e["deprecated"] !== "string") return false;
  const meta = e["peerDependenciesMeta"];
  return meta === undefined || (isObj(meta) && Object.values(meta).every((v) => isObj(v) && sorted(v).join() === "optional" && typeof v["optional"] === "boolean"));
};

const depMap = (m: unknown): boolean => isObj(m) && Object.entries(m).every(([k, v]) => plain(k, new RegExp(`^${NAME}$`)) && plain(v, DEP_VALUE));

const newSnapshot = (e: unknown): boolean => {
  if (!isObj(e) || !Object.keys(e).every((k) => SNAPSHOT_FIELDS.has(k))) return false;
  for (const f of ["dependencies", "optionalDependencies"]) if (e[f] !== undefined && !depMap(e[f])) return false;
  const t = e["transitivePeerDependencies"];
  if (t !== undefined && !(Array.isArray(t) && t.every((x) => plain(x, new RegExp(`^${NAME}$`))))) return false;
  return e["optional"] === undefined || typeof e["optional"] === "boolean";
};

function mapProblem(name: string, before: unknown, after: unknown, ok: (e: unknown) => boolean, added: string[]): string | undefined {
  if (!isObj(before) || !isObj(after)) return `${name} is not a mapping`;
  const keys = Object.keys(after);
  if (keys.length > OOPS_MAX_ENTRIES) return `${name} has ${keys.length} entries, more than ${OOPS_MAX_ENTRIES}`;
  for (const [k, v] of Object.entries(after)) {
    const shown = JSON.stringify(k.slice(0, 80));
    if (Object.hasOwn(before, k)) {
      if (!isDeepStrictEqual(before[k], v)) return `${name} entry ${shown} was there and changed`;
    } else if (!plain(k, PKG_KEY)) return `${name} key ${shown} is not a registry name and version`;
    else if (!ok(v)) return `${name} entry ${shown} is not a plain registry entry`;
    else added.push(k.slice(0, k.indexOf("(") === -1 ? undefined : k.indexOf("(")));
    if (added.length > OOPS_MAX_ADDED) return `${name} adds more than ${OOPS_MAX_ADDED} packages`;
  }
  return undefined;
}

type ManifestOf = (importer: string) => Promise<unknown>;

/** The dependency maps of an importer or a manifest, name to specifier. The lockfile and the manifest after the change must say the same. */
const specifiersOf = (field: unknown, lock: boolean): Map<string, unknown> | undefined => {
  if (field === undefined) return new Map();
  if (!isObj(field)) return undefined;
  return new Map(Object.entries(field).map(([k, v]) => [k, lock ? (isObj(v) ? v["specifier"] : undefined) : v]));
};

async function importerProblem(before: unknown, after: unknown, manifestOf: ManifestOf, changed: string[]): Promise<string | undefined> {
  if (!isObj(before) || !isObj(after)) return "importers is not a mapping";
  if (Object.keys(after).length > OOPS_MAX_IMPORTERS) return `importers has more than ${OOPS_MAX_IMPORTERS} projects`;
  if (!isDeepStrictEqual(sorted(before), sorted(after))) return "importers adds or removes a project";
  for (const [path, a] of Object.entries(after)) {
    const b = before[path];
    if (!isObj(a) || !isObj(b)) return "an importer is not a mapping";
    if (!isDeepStrictEqual(sorted(a), sorted(b))) return "an importer adds or removes a field";
    const manifest = await manifestOf(path);
    if (!isObj(manifest)) return `the importer ${JSON.stringify(path.slice(0, 60))} has no package.json`;
    for (const f of IMPORTER_DEP_FIELDS) {
      const [mine, theirs] = [specifiersOf(a[f], true), specifiersOf(manifest[f], false)];
      if (mine === undefined || theirs === undefined || !isDeepStrictEqual([...mine].sort(), [...theirs].sort())) return `the importer ${JSON.stringify(path.slice(0, 60))} and its package.json differ in ${f} (names or specifiers)`;
    }
    for (const f of Object.keys(a)) {
      if (!IMPORTER_DEP_FIELDS.includes(f)) {
        if (!isDeepStrictEqual(a[f], b[f])) return `an importer changes ${JSON.stringify(f.slice(0, 40))}`;
        continue;
      }
      const [x, y] = [a[f], b[f]];
      if (!isObj(x) || !isObj(y) || !isDeepStrictEqual(sorted(x), sorted(y))) return `an importer adds or removes a name in ${f}`;
      for (const [name, entry] of Object.entries(x)) {
        if (isDeepStrictEqual(entry, y[name])) continue;
        const version = isObj(entry) ? entry["version"] : undefined;
        const base = typeof version === "string" ? version.slice(0, version.indexOf("(") === -1 ? undefined : version.indexOf("(")) : "";
        if (!isObj(entry) || sorted(entry).join() !== "specifier,version" || !plain(entry["specifier"], SPECIFIER) || !plain(version, DEP_VALUE)) return `the importer entry ${JSON.stringify(name.slice(0, 60))} is not a registry version`;
        if (!satisfies(base, String(entry["specifier"]))) return `the importer entry ${JSON.stringify(name.slice(0, 60))} has the version ${JSON.stringify(base.slice(0, 40))}, which does not satisfy its specifier ${JSON.stringify(String(entry["specifier"]).slice(0, 40))}`;
        changed.push(`${name.slice(0, 60)}@${base.slice(0, 40)}`);
      }
    }
  }
  return undefined;
}

export type LockReview = { problem: string } | { problem?: undefined; packages: string[] };

/**
 * The change of `pnpm-lock.yaml` from `before` to `after` is only a swap of registry packages, and the importers agree with the
 * `package.json` after the change (`manifestOf(importer)`: its parsed JSON, or undefined when there is none). On success: the added and
 * changed packages as `name@version`, bounded: a package that the lockfile adds from the registry cannot be proven without the registry,
 * so a person is shown the list (spec 7.3 puts every lockfile change in tier high).
 */
export async function lockfileReview(before: Buffer, after: Buffer, manifestOf: ManifestOf): Promise<LockReview> {
  const [b, a] = [load(before), load(after)];
  if (typeof b === "string") return { problem: `the lockfile before: ${b}` };
  if (typeof a === "string") return { problem: `the lockfile after: ${a}` };
  if (!isDeepStrictEqual(sorted(b), sorted(a))) return { problem: "the lockfile adds or removes a top-level field" };
  for (const k of Object.keys(a)) {
    if (!MAPS.has(k) && !isDeepStrictEqual(a[k], b[k])) return { problem: `the lockfile changes ${JSON.stringify(k.slice(0, 40))}` };
  }
  const listed: string[] = [];
  const problem = (b["importers"] === undefined && a["importers"] === undefined ? undefined : await importerProblem(b["importers"], a["importers"], manifestOf, listed))
    ?? mapProblem("packages", b["packages"] ?? {}, a["packages"] ?? {}, newPackage, listed)
    ?? mapProblem("snapshots", b["snapshots"] ?? {}, a["snapshots"] ?? {}, newSnapshot, []);
  if (problem !== undefined) return { problem };
  const all = [...new Set(listed)].sort();
  return { packages: all.length > OOPS_LIST_MAX ? [...all.slice(0, OOPS_LIST_MAX), `and ${all.length - OOPS_LIST_MAX} more`] : all };
}

/** Undefined when the lockfile change is allowed (see `lockfileReview`); else the reason. */
export async function lockfileProblem(before: Buffer, after: Buffer, manifestOf: ManifestOf): Promise<string | undefined> {
  return (await lockfileReview(before, after, manifestOf)).problem;
}
