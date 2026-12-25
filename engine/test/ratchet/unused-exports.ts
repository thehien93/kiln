import { relative } from "node:path";
import { API, SymbolFlags } from "typescript/unstable/sync";
import { SyntaxKind } from "typescript/unstable/ast";

// L171 (AJ): finds the exported functions of production code that no production code calls. Uses the compiler's checker, so a name that
// two modules share is told apart. NOT counted as a user: a test, a testkit, a fixture, a child program, and an import or re-export
// (an `index.ts` that re-exports a function does not use it). Counted: any other reference, also in the declaring file.
// NOT seen: a function reached only through `export default`, `export { f }` of an unexported function, a class method, or a call by string.

type N = { kind: number; pos: number; text?: string; parent: N; name?: N; initializer?: N; modifiers?: readonly N[]; declarationList?: { declarations: readonly N[] }; forEachChild: (cb: (c: N) => undefined) => void };
type Sym = { id: number; flags: number; getExportSymbol(): Sym };
type Project = {
  program: { getSourceFileNames(): readonly string[]; getSourceFile(f: string): (N & { statements: readonly N[] }) | undefined };
  checker: { getSymbolAtLocation(n: N): Sym | undefined; getAliasedSymbol(s: Sym): Sym; resolveName(name: string, meaning: number, location: N): Sym | undefined };
};

const NOT_PRODUCTION = /(\.test\.ts|test-[a-z-]+\.ts|test-helpers\.ts|testkit\.ts|[a-z-]*fixtures?\.ts|fake-world\.ts|[a-z-]*child\.ts|[a-z]+-kit\.ts|budget\/kit\.ts)$|\/fixtures\//;
export const isProduction = (rel: string): boolean => /^engine\/src\//.test(rel) && !NOT_PRODUCTION.test(rel);

export function openProject(cwd: string, tsconfig: string): { project: Project; close: () => void } {
  const api = new API({ cwd });
  const project = api.updateSnapshot({ openProject: tsconfig }).getProject(tsconfig) as unknown as Project;
  return { project, close: () => api.close() };
}

const isFunctionValue = (n: N | undefined): boolean => n !== undefined && (n.kind === SyntaxKind.ArrowFunction || n.kind === SyntaxKind.FunctionExpression);
const exported = (n: N): boolean => (n.modifiers ?? []).some((m) => m.kind === SyntaxKind.ExportKeyword);
const DECLARATION_SIDE = new Set<number>([SyntaxKind.ImportSpecifier, SyntaxKind.ExportSpecifier, SyntaxKind.ImportClause, SyntaxKind.NamespaceImport]);

function resolve(project: Project, n: N): number | undefined {
  // `{ f }` names a property and a value: the property symbol is the first answer, so the value is looked up by name.
  let s = n.parent.kind === SyntaxKind.ShorthandPropertyAssignment ? project.checker.resolveName(n.text ?? "", SymbolFlags.Value, n) : project.checker.getSymbolAtLocation(n);
  if (s !== undefined && (s.flags & SymbolFlags.Alias) !== 0) s = project.checker.getAliasedSymbol(s);
  return s?.getExportSymbol().id;
}

/** `file#name` of every exported function that no other production reference resolves to. */
export function unusedExports(project: Project, base: string): string[] {
  const files = project.program.getSourceFileNames().map((f) => ({ f, rel: relative(base, f) })).filter((x) => isProduction(x.rel));
  const declared = new Map<number, string>();
  const nameNodes = new Set<string>();
  for (const { f, rel } of files) {
    for (const st of project.program.getSourceFile(f)?.statements ?? []) {
      if (!exported(st)) continue;
      const found = st.kind === SyntaxKind.FunctionDeclaration && st.name !== undefined ? [st.name]
        : (st.declarationList?.declarations ?? []).filter((d) => isFunctionValue(d.initializer) && d.name !== undefined).map((d) => d.name as N);
      for (const name of found) {
        const id = resolve(project, name);
        if (id === undefined) continue;
        declared.set(id, `${rel}#${name.text}`);
        nameNodes.add(`${f}:${name.pos}`);
      }
    }
  }
  const names = new Set([...declared.values()].map((k) => k.split("#")[1] as string));
  const used = new Set<number>();
  for (const { f } of files) {
    const visit = (n: N): undefined => {
      if (n.kind === SyntaxKind.Identifier && names.has(n.text ?? "") && !DECLARATION_SIDE.has(n.parent.kind) && !nameNodes.has(`${f}:${n.pos}`)) {
        const id = resolve(project, n);
        if (id !== undefined && declared.has(id)) used.add(id);
      }
      n.forEachChild(visit);
      return undefined;
    };
    project.program.getSourceFile(f)?.forEachChild(visit);
  }
  return [...declared].filter(([id]) => !used.has(id)).map(([, k]) => k).sort();
}
