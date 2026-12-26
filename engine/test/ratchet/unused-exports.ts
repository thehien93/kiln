import { dirname, relative, resolve as resolvePath } from "node:path";
import { API, SymbolFlags } from "typescript/unstable/sync";
import { SyntaxKind } from "typescript/unstable/ast";

// L171 (AJ): finds the exported functions, classes, const functions and object members of production code that no production code names.
// Uses the compiler's checker, so a name that two modules share is told apart, and `import { x as y }` and
// `const { x } = await import(..)` are resolved. A reference inside the declaration itself (recursion), an import, a re-export
// (`index.ts`) and anything in a test file do not count; every other reference does.
// NOT seen (a reachability walk from the entry points was tried and gives 180 entries, most of them one dead chain, and takes 8 s):
// a declaration that only another unused declaration, or two that only each other, name; `export default`; an unexported function
// that nothing names; a class method nobody calls; a call by string or by a name built at run time. Two forms still pass for a use:
// `typeof f` in a type (a name in a type position is a reference) and a const that holds the result of a call (`export const h = make()`
// is a function value that is never tracked).

export type N = { kind: number; pos: number; end: number; text?: string; parent: N; name?: N; propertyName?: N; initializer?: N; expression?: N; modifiers?: readonly N[]; declarationList?: { declarations: readonly N[] }; properties?: readonly N[]; elements?: readonly N[]; arguments?: readonly N[]; forEachChild: (cb: (c: N) => undefined) => void };
type Sym = { id: number; flags: number; getExportSymbol(): Sym };
type Source = N & { statements: readonly N[] };
type Project = {
  program: { getSourceFileNames(): readonly string[]; getSourceFile(f: string): Source | undefined };
  checker: { getSymbolAtLocation(n: N): Sym | undefined; getAliasedSymbol(s: Sym): Sym; resolveName(name: string, meaning: number, location: N): Sym | undefined };
};

/** Test helpers that sit in a production folder, by exact path. A production file that production code imports is never in this set (the ratchet test checks it). */
export const NON_PRODUCTION: ReadonlySet<string> = new Set([
  "adapters/agent/test-kit.ts", "budget/kit.ts", "checkpoint/recover-child.ts", "checkpoint/test-child.ts", "checkpoint/test-fixtures.ts",
  "cli/hold-runtime-child.ts", "context/test-fixtures.ts", "doctor/test-fixtures.ts", "dossier/child.ts", "dossier/fixtures.ts",
  "evaluate/docker-fixture.ts", "evaluate/fake-world.ts", "evaluate/test-fixtures.ts", "gates/gate-test-helpers.ts", "git/test-child.ts",
  "git/test-helpers.ts", "intake/driver-child.ts", "intake/driver-testkit.ts", "intake/test-fixtures.ts",
  "metrics/test-db.ts", "pr/test-fixtures.ts", "publish/test-child.ts", "reconciler/ports-child-comment.ts", "reconciler/ports-child.ts",
  "reconciler/ports-testkit.ts", "reconciler/testkit.ts", "reconciler/tick-child.ts", "run/dossier-kit.ts", "run/finalize-kit.ts", "run/kill-child.ts",
  "run/oops-fixtures.ts", "run/oops-kit.ts", "run/test-kit.ts", "scheduler/claim-child.ts", "scheduler/exit-child.ts", "scheduler/testkit.ts", "start/fake-net.ts", "start/process-kit.ts", "start/start-child.ts", "start/testkit.ts",
  "state/table.cases.ts", "state/test-kit.ts", "state/test-seed.ts", "tracker/test-fixtures.ts", "transfer/test-fixtures.ts",
  "verify/test-docker.ts", "verify/test-fixture.ts", "verify/test-pnpm.ts", "verify/test-prisma.ts", "verify/test-registry.ts", "verify/test-tar.ts",
].map((p) => `engine/src/${p}`));
export const isProduction = (rel: string): boolean => /^engine\/src\//.test(rel) && !/\.test\.ts$/.test(rel) && !/\/fixtures\//.test(rel) && !/\/test-support\.ts$/.test(rel) && !NON_PRODUCTION.has(rel);

export function openProject(cwd: string, tsconfig: string): { project: Project; close: () => void } {
  const api = new API({ cwd });
  const project = api.updateSnapshot({ openProject: tsconfig }).getProject(tsconfig) as unknown as Project;
  return { project, close: () => api.close() };
}

const K = SyntaxKind;
const isFnValue = (n: N | undefined): boolean => n !== undefined && (n.kind === K.ArrowFunction || n.kind === K.FunctionExpression || n.kind === K.ClassExpression);
const exported = (n: N): boolean => (n.modifiers ?? []).some((m) => m.kind === K.ExportKeyword);
const DECLARATION_SIDE = new Set<number>([K.ImportSpecifier, K.ExportSpecifier, K.ImportClause, K.NamespaceImport]);
const isImportCall = (n: N | undefined): n is N => n !== undefined && n.kind === K.CallExpression && n.expression?.kind === K.ImportKeyword;

type Tracked = { id: number; key: string; report: boolean };

function resolve(project: Project, n: N): number | undefined {
  // `{ f }` names a property and a value: the property symbol is the first answer, so the value is looked up by name.
  let s = n.parent.kind === K.ShorthandPropertyAssignment ? project.checker.resolveName(n.text ?? "", SymbolFlags.Value, n) : project.checker.getSymbolAtLocation(n);
  if (s !== undefined && (s.flags & SymbolFlags.Alias) !== 0) s = project.checker.getAliasedSymbol(s);
  return s?.getExportSymbol().id;
}

/** The tracked declarations of one file: functions, classes, const functions and the function members of an object const. */
type Decl = { node: N; t: Tracked; members: Tracked[]; namePos: number[] };
function declarationsOf(project: Project, sf: Source, rel: string): Decl[] {
  const out: Decl[] = [];
  const track = (node: N, name: N | undefined, report: boolean, members: Tracked[] = [], namePos: number[] = []): void => {
    const id = name === undefined ? undefined : resolve(project, name);
    if (id !== undefined && name !== undefined) out.push({ node, t: { id, key: `${rel}#${name.text}`, report }, members, namePos: [name.pos, ...namePos] });
  };
  for (const st of sf.statements) {
    const ex = exported(st);
    if (!ex) continue;
    if (st.kind === K.FunctionDeclaration || st.kind === K.ClassDeclaration) track(st, st.name, ex);
    for (const d of st.declarationList?.declarations ?? []) {
      if (isFnValue(d.initializer)) track(d, d.name, ex);
      else if (d.initializer?.kind === K.ObjectLiteralExpression) {
        const props = (d.initializer.properties ?? []).filter((p) => p.name !== undefined && (p.kind === K.MethodDeclaration || isFnValue(p.initializer)));
        const members = props.flatMap((p) => { const id = resolve(project, p.name as N); return id === undefined ? [] : [{ id, key: `${rel}#${d.name?.text}.${(p.name as N).text}`, report: ex }]; });
        if (members.length > 0) track(d, d.name, false, members, props.map((p) => (p.name as N).pos));
      }
    }
  }
  return out;
}

/** `file#name` of each name that `const { name } = await import("./file.ts")` takes. */
function dynamicImportKeys(n: N, from: string, base: string): string[] {
  if (n.kind !== K.VariableDeclaration || n.name?.kind !== K.ObjectBindingPattern) return [];
  const call = n.initializer?.kind === K.AwaitExpression ? n.initializer.expression : n.initializer;
  const spec = isImportCall(call) ? call.arguments?.[0]?.text : undefined;
  if (spec === undefined || !spec.startsWith(".")) return [];
  return (n.name.elements ?? []).map((e) => `${relative(base, resolvePath(dirname(from), spec))}#${(e.propertyName ?? e.name)?.text}`);
}

/** `file#name` of every exported declaration that no running production code reaches. */
export function unusedExports(project: Project, base: string): string[] {
  const files = project.program.getSourceFileNames().map((f) => ({ f, rel: relative(base, f) })).filter((x) => isProduction(x.rel));
  const tracked = new Map<number, Tracked>();
  const byKey = new Map<string, number>();
  const nameNodes = new Set<string>();
  const owned = new Map<N, Decl>();
  for (const { f, rel } of files) {
    for (const d of declarationsOf(project, project.program.getSourceFile(f) as Source, rel)) {
      owned.set(d.node, d);
      for (const t of [d.t, ...d.members]) { tracked.set(t.id, t); byKey.set(t.key, t.id); }
      for (const pos of d.namePos) nameNodes.add(`${f}:${pos}`);
    }
  }
  const names = new Set([...tracked.values()].flatMap((t) => (t.key.split("#")[1] as string).split(".")));
  const used = new Set<number>();
  const link = (owner: number, to: number): void => { if (owner !== to) used.add(to); };
  const members = new Map<number, number[]>([...owned.values()].filter((d) => d.members.length > 0).map((d) => [d.t.id, d.members.map((m) => m.id)]));
  // `obj.prop` resolves to a copy of the property's symbol, not to the one of the declaration: members are matched by object and name.
  const memberOf = new Map<string, number>([...owned.values()].flatMap((d) => d.members.map((m): [string, number] => [`${d.t.id}.${m.key.split(".").pop()}`, m.id])));
  for (const { f } of files) {
    const sf = project.program.getSourceFile(f) as Source;
    const local = new Set(names);
    const visit = (owner: number, n: N): undefined => {
      if (n.kind === K.ImportSpecifier && n.propertyName !== undefined && names.has(n.propertyName.text ?? "")) local.add(n.name?.text ?? "");
      for (const key of dynamicImportKeys(n, f, base)) { const id = byKey.get(key); if (id !== undefined) link(owner, id); }
      if (n.kind === K.Identifier && n.parent.kind === K.PropertyAccessExpression && n.parent.name === n && n.parent.expression?.kind === K.Identifier) {
        const obj = resolve(project, n.parent.expression);
        const m = obj === undefined ? undefined : memberOf.get(`${obj}.${n.text}`);
        if (m !== undefined) link(owner, m);
      }
      if (n.kind === K.Identifier && local.has(n.text ?? "") && !DECLARATION_SIDE.has(n.parent.kind) && !nameNodes.has(`${f}:${n.pos}`)) {
        const id = resolve(project, n);
        if (id !== undefined && tracked.has(id)) {
          link(owner, id);
          const whole = members.get(id);
          const access = n.parent.kind === K.PropertyAccessExpression && n.parent.expression === n;
          if (whole !== undefined && !access) for (const m of whole) link(owner, m);
        }
      }
      n.forEachChild((c) => visit(owner, c));
      return undefined;
    };
    for (const st of sf.statements) {
      const own = owned.get(st);
      if (own !== undefined) visit(own.t.id, st);
      else if (st.declarationList !== undefined) for (const d of st.declarationList.declarations) visit(owned.get(d)?.t.id ?? 0, d);
      else visit(0, st);
    }
  }
  return [...tracked.values()].filter((t) => t.report && !used.has(t.id)).map((t) => t.key).sort();
}
