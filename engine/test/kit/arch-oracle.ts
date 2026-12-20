// An oracle for the arch tokenizer (L47, L66): the TypeScript compiler's own parser says which loader forms a program
// holds, and the kit analysis must report each as an edge or make the file unchecked. Nothing is read from disk.
import {
  type CallExpression, type Node, SyntaxKind, isBinaryExpression, isCallExpression, isElementAccessExpression, isExportDeclaration, isExternalModuleReference, isIdentifier, isImportDeclaration, isNewExpression,
  isImportEqualsDeclaration, isNoSubstitutionTemplateLiteral, isPropertyAccessExpression, isStringLiteral,
} from "typescript/unstable/ast";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";
import { descendants } from "../ratchet/parse.ts";

export type Source = { name: string; text: string };
/** One loader form the compiler sees: a static specifier, or a form (dynamic, a loader name, `.constructor`) that must make the file unchecked. */
export type Sighting = { static: string } | { word: string };
export type Parsed = { name: string; broken: boolean; sightings: Sighting[] };

const ROOT = "/oracle";
const GLOBALS = new Set(["globalThis", "global", "window", "self", "process", "module", "Reflect", "exports"]);
const LOADER_STRINGS = new Set(["require", "createRequire", "eval", "importScripts", "getBuiltinModule", "_load", "mainModule", "binding", "dlopen", "Function", "constructor"]);
const REFLECT = new Set(["get", "apply", "construct", "getOwnPropertyDescriptor"]);
const WORDS = new Set(["require", "createRequire", "eval", "importScripts", "getBuiltinModule", "_load", "mainModule", "dlopen"]);

const literal = (n: Node | undefined): string | undefined => (n !== undefined && (isStringLiteral(n) || isNoSubstitutionTemplateLiteral(n)) ? n.text : undefined);

function callSighting(n: CallExpression, accounted: Set<Node>): Sighting | undefined {
  const callee = n.expression;
  const isImport = callee.kind === SyntaxKind.ImportKeyword;
  if (!isImport && !(isIdentifier(callee) && callee.text === "require")) return undefined;
  accounted.add(callee);
  const arg = n.arguments.length === 1 ? n.arguments[0] : undefined;
  const spec = literal(arg);
  return spec !== undefined ? { static: spec } : { word: isImport ? "import(...)" : "require(...)" };
}

/** The forms the gate claims to refuse besides imports: computed access on a global, `Function`, `process.binding`, `Reflect.get`, a loader name as a string. */
function forms(n: Node, out: Sighting[]): void {
  if (isElementAccessExpression(n) && isIdentifier(n.expression) && GLOBALS.has(n.expression.text)) out.push({ word: `computed access on ${n.expression.text}` });
  else if ((isCallExpression(n) || isNewExpression(n)) && isIdentifier(n.expression) && n.expression.text === "Function") out.push({ word: "Function(" });
  else if (isPropertyAccessExpression(n) && n.name.text === "binding" && isIdentifier(n.expression) && n.expression.text === "process") out.push({ word: "process.binding" });
  else if (isPropertyAccessExpression(n) && isIdentifier(n.expression) && n.expression.text === "Reflect" && REFLECT.has(n.name.text)) out.push({ word: `Reflect.${n.name.text}` });
  else if ((isStringLiteral(n) || isNoSubstitutionTemplateLiteral(n)) && n.parent !== undefined && !isImportDeclaration(n.parent) && !isExportDeclaration(n.parent) && !isCallExpression(n.parent) && LOADER_STRINGS.has(n.text)) out.push({ word: `the string ${n.text}` });
}

/** The loader forms of one parsed file, by the compiler's reading. */
export function sightingsOf(root: Node): Sighting[] {
  const out: Sighting[] = [];
  const accounted = new Set<Node>();
  const harmless = new Set<Node>(); // `.constructor` followed by `.name`
  const nodes = descendants(root);
  const EQUALITY = new Set([SyntaxKind.EqualsEqualsToken, SyntaxKind.EqualsEqualsEqualsToken, SyntaxKind.ExclamationEqualsToken, SyntaxKind.ExclamationEqualsEqualsToken]);
  for (const n of nodes) {
    if (isBinaryExpression(n) && EQUALITY.has(n.operatorToken.kind) && isPropertyAccessExpression(n.left) && n.left.name.text === "constructor") harmless.add(n.left.name);
  }
  for (const n of nodes) {
    if (isPropertyAccessExpression(n) && n.name.text === "name" && isPropertyAccessExpression(n.expression) && n.expression.name.text === "constructor") harmless.add(n.expression.name);
  }
  for (const n of nodes) {
    if ((isImportDeclaration(n) || isExportDeclaration(n)) && n.moduleSpecifier !== undefined) {
      const spec = literal(n.moduleSpecifier);
      out.push(spec !== undefined ? { static: spec } : { word: "module specifier" });
    } else if (isImportEqualsDeclaration(n) && isExternalModuleReference(n.moduleReference)) {
      const spec = literal(n.moduleReference.expression);
      out.push(spec !== undefined ? { static: spec } : { word: "import = require" });
    } else if (isCallExpression(n)) {
      const s = callSighting(n, accounted);
      if (s !== undefined) out.push(s);
    }
  }
  for (const n of nodes) forms(n, out);
  for (const n of nodes) {
    if (!isIdentifier(n) || accounted.has(n)) continue;
    if (WORDS.has(n.text)) out.push({ word: n.text });
    else if (n.text === "constructor" && !harmless.has(n) && n.parent !== undefined && isPropertyAccessExpression(n.parent)) out.push({ word: ".constructor" });
  }
  return out;
}

/** Parses every source in one in-memory project. `name`'s extension picks the language (.ts, .tsx, .mjs, ...). */
export function parseAll(sources: readonly Source[]): Parsed[] {
  const files = Object.fromEntries(sources.map((s, i) => [`${ROOT}/${i}/${s.name}`, s.text]));
  const config = JSON.stringify({ compilerOptions: { noLib: true, noResolve: true, types: [], allowJs: true, jsx: "preserve" }, files: Object.keys(files).map((f) => f.slice(ROOT.length + 1)) });
  const api = new API({ cwd: ROOT, fs: createVirtualFileSystem({ ...files, [`${ROOT}/tsconfig.json`]: config }) });
  try {
    const project = api.updateSnapshot({ openProjects: [`${ROOT}/tsconfig.json`] }).getProject(`${ROOT}/tsconfig.json`);
    if (project === undefined) throw new Error("the TypeScript API did not open the in-memory project");
    return sources.map((s, i) => {
      const path = `${ROOT}/${i}/${s.name}`;
      const file = project.program.getSourceFile(path);
      if (file === undefined || file.text !== s.text) throw new Error(`the TypeScript API did not return source ${i} (${s.name})`);
      const broken = project.program.getSyntacticDiagnostics(path).length > 0;
      return { name: s.name, broken, sightings: broken ? [] : sightingsOf(file) };
    });
  } finally {
    api.close();
  }
}

/** The kit's `?query` and `#hash` rule, written again here so the oracle does not call the code it checks. */
export function cleanSpec(spec: string): string {
  const cut = spec.slice(1).search(/[?#]/);
  return cut === -1 ? spec : spec.slice(0, cut + 1);
}

/** Why the analysis misses something the compiler sees, or undefined when it does not. */
export function miss(sightings: readonly Sighting[], result: { edges: { specifier: string }[]; unchecked: string[] }): string | undefined {
  if (result.unchecked.length > 0) return undefined;
  for (const s of sightings) {
    if ("word" in s) return `the compiler sees ${s.word}, the check reports nothing`;
    if (!result.edges.some((e) => e.specifier === cleanSpec(s.static))) return `the compiler sees an import of ${JSON.stringify(s.static)}, the check has no edge for it`;
  }
  return undefined;
}
