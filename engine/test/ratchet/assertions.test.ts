import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { API } from "typescript/unstable/sync";
import { SyntaxKind } from "typescript/unstable/ast";

// Ratchet (L159: turn the scan round). In the production files of engine/src/run/ and engine/src/state/ EVERY type assertion the
// compiler parsed is a finding, whatever its spelling: `x as T`, `<T>x`, `x as unknown as T`, an alias (`type C = T; x as C`),
// `as any`, an `any` annotation, and any call whose result the checker types as `any` (`JSON.parse`, a method of an untyped module).
// `as const` is the only free one. What exists today is pinned in assertions.pinned.json (file + the start of the expression + a hash
// of all of it). The list may only shrink: a pinned entry that is gone fails the test until it is deleted from the file, a new one fails
// the test. Text goes into `CleanText` in one place only (state/clean.ts), and a value of untrusted shape is validated, not asserted.
const ROOT = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
const SCOPE = /\/engine\/src\/(run|state)\//;
const PINNED = JSON.parse(readFileSync(new URL("./assertions.pinned.json", import.meta.url), "utf8")) as string[];

type Finding = { key: string; kind: string; where: string };
type Source = { fileName: string; text: string; forEachChild: (cb: (n: Node) => void) => void };
type Node = { kind: number; pos: number; end: number; forEachChild: (cb: (n: Node) => void) => void };
type Project = { program: { getSourceFileNames(): readonly string[]; getSourceFile(f: string): Source | undefined }; checker: { getTypeAtLocation(n: Node): { flags: number } | undefined } };

const TYPE_ANY = 1;
const apis: API[] = [];
after(() => { for (const a of apis) a.close(); });

function open(tsconfig: string): Project {
  const api = new API({ cwd: ROOT });
  apis.push(api);
  return api.updateSnapshot({ openProject: tsconfig }).getProject(tsconfig) as unknown as Project;
}

function findings(project: Project, want: (file: string) => boolean, base: string): Finding[] {
  const out: Finding[] = [];
  for (const file of project.program.getSourceFileNames()) {
    if (!want(file)) continue;
    const sf = project.program.getSourceFile(file);
    if (sf === undefined) continue;
    const rel = relative(base, file);
    const visit = (n: Node): void => {
      const text = sf.text.slice(n.pos, n.end).trim().replace(/\s+/g, " ");
      const add = (kind: string): void => void out.push({ kind, where: rel, key: `${rel} :: ${text.slice(0, 70)} #${createHash("sha1").update(text).digest("hex").slice(0, 8)}` });
      if (n.kind === SyntaxKind.AsExpression || n.kind === SyntaxKind.TypeAssertionExpression) {
        if (!/\bas\s+const$/.test(text)) add("assertion");
      } else if (n.kind === SyntaxKind.AnyKeyword) add("any");
      else if (n.kind === SyntaxKind.CallExpression && ((project.checker.getTypeAtLocation(n)?.flags ?? 0) & TYPE_ANY) !== 0) add("call that returns any");
      n.forEachChild(visit);
    };
    sf.forEachChild(visit);
  }
  return out;
}

test("every type assertion, `any` and any-returning call in the production files of run/ and state/ is on the pinned list; the list only shrinks", () => {
  const found = findings(open(join(ROOT, "tsconfig.json")), (f) => SCOPE.test(f) && !/\.test\.ts$/.test(f), ROOT);
  assert.ok(found.length > 50, "the scan reads the files");
  const left = new Map<string, number>();
  for (const k of PINNED) left.set(k, (left.get(k) ?? 0) + 1);
  const fresh: string[] = [];
  for (const f of found) {
    const n = left.get(f.key) ?? 0;
    if (n === 0) fresh.push(f.key);
    else left.set(f.key, n - 1);
  }
  assert.deepEqual(fresh, [], "a new assertion: validate the value, or get a typed value from its owner; do not cast. (Never add to the pinned list.)");
  const gone = [...left].filter(([, n]) => n > 0).map(([k, n]) => `${k} x${n}`);
  assert.deepEqual(gone, [], "a pinned assertion is gone: delete its line from assertions.pinned.json");
});

test("the scan finds every spelling of a bypass and lets `as const` through", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-assert-"));
  const file = join(dir, "sample.ts");
  const lines = [
    "declare const brand: unique symbol;",
    "type CleanText = string & { readonly [brand]: true };",
    "declare const raw: string;",
    'export const never1 = "raw" as never;',
    "export const any1 = raw as any;",
    "type Alias = CleanText;",
    "export const alias1 = raw as Alias;",
    "export const parsed = JSON.parse(raw);",
    "export const angle = <CleanText>raw;",
    "export const twice = (raw as unknown) as CleanText;",
    "export function anyReturn(): any { return 1; }",
    'export const fine = ["x"] as const;',
  ];
  writeFileSync(file, `${lines.join("\n")}\n`);
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "es2024", lib: ["es2024"], types: [] }, files: ["sample.ts"] }));
  const got = findings(open(join(dir, "tsconfig.json")), () => true, dir).map((f) => `${f.kind}:${f.key.split(" :: ")[1]!.split(" #")[0]}`);
  for (const must of [
    'assertion:"raw" as never', "any:any", "assertion:raw as any", "assertion:raw as Alias", "call that returns any:JSON.parse(raw)",
    "assertion:<CleanText>raw", "assertion:(raw as unknown) as CleanText", "assertion:raw as unknown",
  ]) assert.ok(got.includes(must), `${must} is found; got ${JSON.stringify(got)}`);
  assert.ok(!got.some((g) => g.includes("as const")), "as const is free");
});
