/**
 * A small own check "does this exact version satisfy this specifier" for the forms the oops run may write: a plain version, `^` and `~`
 * (partial `1` and `1.2` too), with a pre-release. Every other form (`*`, `x`, `>=`, `||`, tags, ranges with spaces) answers false.
 * No semver package: only these forms exist here, and a form that is not understood is refused, never guessed.
 */
type Parsed = { n: [number, number, number]; parts: number; pre: string[] | undefined };

const N = "(0|[1-9]\\d{0,8})";
const VERSION = new RegExp(`^${N}\\.${N}\\.${N}(?:-([0-9A-Za-z.-]{1,40}))?(?:\\+[0-9A-Za-z.-]{1,40})?$`);
const SPEC = new RegExp(`^([\\^~]?)${N}(?:\\.${N})?(?:\\.${N})?(?:-([0-9A-Za-z.-]{1,40}))?$`);

const idsOf = (pre: string | undefined): string[] | undefined => (pre === undefined ? undefined : pre.split("."));
const validIds = (ids: string[] | undefined): boolean => ids === undefined || ids.every((x) => /^(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)$/.test(x));

export function parseVersion(v: string): Parsed | undefined {
  const m = VERSION.exec(v);
  if (m === null) return undefined;
  const pre = idsOf(m[4]);
  return validIds(pre) ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], parts: 3, pre } : undefined;
}

const cmpTuple = (a: readonly number[], b: readonly number[]): number => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? 0) < (b[i] ?? 0) ? -1 : 1;
  return 0;
};

/** Semver precedence of the pre-release part: a release is above any pre-release; numbers are below words; a shorter list is below. */
function cmpPre(a: string[] | undefined, b: string[] | undefined): number {
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i]!, b[i]!];
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) { if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1; }
    else if (nx !== ny) return nx ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

/** The first version that is NOT in the range of `^`/`~`/a partial plain version. */
function upper(kind: string, n: [number, number, number], parts: number): [number, number, number] {
  if (kind === "~") return parts === 1 ? [n[0] + 1, 0, 0] : [n[0], n[1] + 1, 0];
  if (kind === "") return parts === 1 ? [n[0] + 1, 0, 0] : [n[0], n[1] + 1, 0]; // a partial plain version: `1` is `1.x`, `1.2` is `1.2.x`
  if (n[0] > 0 || parts === 1) return [n[0] + 1, 0, 0];
  if (n[1] > 0 || parts === 2) return [0, n[1] + 1, 0];
  return [0, 0, n[2] + 1];
}

/** True only when `version` is a plain version in the range `specifier` (npm semantics for the forms above, pre-releases included). */
export function satisfies(version: string, specifier: string): boolean {
  const v = parseVersion(version);
  const s = SPEC.exec(specifier);
  if (v === undefined || s === null) return false;
  const kind = s[1]!;
  const parts = s[3] === undefined ? 1 : s[4] === undefined ? 2 : 3;
  const pre = idsOf(s[5]);
  if (!validIds(pre) || (pre !== undefined && parts !== 3)) return false;
  const lo: [number, number, number] = [Number(s[2]), Number(s[3] ?? 0), Number(s[4] ?? 0)];
  if (v.pre !== undefined && (pre === undefined || cmpTuple(v.n, lo) !== 0)) return false; // a pre-release only satisfies a range that names one on the same x.y.z
  if (kind === "" && parts === 3) return cmpTuple(v.n, lo) === 0 && cmpPre(v.pre, pre) === 0;
  const c = cmpTuple(v.n, lo);
  if (c < 0 || (c === 0 && cmpPre(v.pre, pre) < 0)) return false;
  return cmpTuple(v.n, upper(kind, lo, parts)) < 0;
}
