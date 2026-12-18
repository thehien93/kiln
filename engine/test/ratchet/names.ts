// What the names in a parsed test file stand for: test functions, test contexts and constants. Used by weakened.ts.

import {
  type ArrowFunction, type CallExpression, type Expression, type FunctionDeclaration, type FunctionExpression, type Identifier, type Node,
  type ParameterDeclaration, type VariableDeclaration, isArrowFunction, isAsExpression, isBindingElement, isCallExpression, isClassDeclaration,
  isElementAccessExpression, isFunctionDeclaration, isFunctionExpression, isIdentifier, isImportClause, isImportDeclaration, isImportSpecifier,
  isNamespaceImport, isNonNullExpression, isParameterDeclaration, isParenthesizedExpression, isPropertyAccessExpression,
  isSatisfiesExpression, isStringLiteral, isTypeAssertion, isTypeReferenceNode, isVariableDeclaration, isVariableDeclarationList, NodeFlags,
} from "typescript/unstable/ast";

type Fn = ArrowFunction | FunctionExpression | FunctionDeclaration;

export interface Names { runners: ReadonlySet<string>; declared: ReadonlyMap<string, readonly Node[]>; nodes: readonly Node[] }

const RUNNERS = ["test", "it", "describe", "suite"];

/** The expression inside parentheses, casts (`as`, `satisfies`, `<T>`) and `!`. */
export function unwrap(node: Node): Node {
  let n = node;
  while (isParenthesizedExpression(n) || isAsExpression(n) || isSatisfiesExpression(n) || isTypeAssertion(n) || isNonNullExpression(n)) n = n.expression;
  return n;
}

const named = (n: Node): n is Node & { name: Identifier } => {
  const name = (n as { name?: Node }).name;
  return name !== undefined && isIdentifier(name)
    && (isVariableDeclaration(n) || isParameterDeclaration(n) || isBindingElement(n) || isFunctionDeclaration(n) || isClassDeclaration(n)
      || isImportSpecifier(n) || isImportClause(n) || isNamespaceImport(n));
};

export function namesOf(nodes: readonly Node[]): Names {
  const declared = new Map<string, Node[]>();
  for (const n of nodes) if (named(n)) declared.set(n.name.text, [...(declared.get(n.name.text) ?? []), n]);
  const runners = new Set(RUNNERS);
  for (const n of nodes) {
    if (isImportSpecifier(n) && n.propertyName !== undefined && RUNNERS.includes(n.propertyName.text)) runners.add(n.name.text);
    if (isImportClause(n) && n.name !== undefined && isImportDeclaration(n.parent) && isStringLiteral(n.parent.moduleSpecifier)
      && n.parent.moduleSpecifier.text === "node:test") runners.add(n.name.text);
  }
  const aliases = nodes.filter((n): n is VariableDeclaration => isVariableDeclaration(n) && isIdentifier(n.name) && n.initializer !== undefined);
  for (let size = 0; size !== runners.size;) {
    size = runners.size;
    for (const a of aliases) if (isRunner(unwrap(a.initializer as Expression), runners)) runners.add((a.name as Identifier).text);
  }
  return { runners, declared, nodes };
}

/** A test function: its name, an alias, a member with such a name (`t.test`), or a member of one (`test.x`). */
export function isRunner(node: Node, runners: ReadonlySet<string>): boolean {
  if (isIdentifier(node)) return runners.has(node.text);
  if (!isPropertyAccessExpression(node)) return false;
  return RUNNERS.includes(node.name.text) || isRunner(unwrap(node.expression), runners);
}

export const isRunnerCall = (node: Node, names: Names): node is CallExpression =>
  isCallExpression(node) && (isRunner(unwrap(node.expression), names.runners) || isRunnerElement(unwrap(node.expression), names));

const isRunnerElement = (node: Node, names: Names): boolean => isElementAccessExpression(node) && isRunner(unwrap(node.expression), names.runners);

/** The initializer of a name declared exactly once in the file, by `const`; otherwise its value is not known. */
export function constantOf(name: string, names: Names): { declaration: VariableDeclaration; value: Expression } | undefined {
  const all = names.declared.get(name) ?? [];
  const d = all[0];
  if (all.length !== 1 || d === undefined || !isVariableDeclaration(d) || d.initializer === undefined) return undefined;
  if (!isVariableDeclarationList(d.parent) || (d.parent.flags & NodeFlags.Const) === 0) return undefined;
  return { declaration: d, value: d.initializer };
}

const isFn = (n: Node): n is Fn => isArrowFunction(n) || isFunctionExpression(n) || isFunctionDeclaration(n);

/**
 * True when `id` is a test context: a parameter typed `TestContext`, or the first parameter of a test's body. With
 * `sure`, no local in that function may have the same name, so `id` cannot be something else.
 */
export function isContext(id: Node, names: Names, sure = false): boolean {
  if (!isIdentifier(id)) return false;
  for (let n: Node | undefined = id.parent; n !== undefined; n = n.parent) {
    if (!isFn(n)) continue;
    const fn = n;
    const param = fn.parameters.find((p) => isIdentifier(p.name) && p.name.text === id.text);
    const shadowed = (names.declared.get(id.text) ?? []).some((d) => !isParameterDeclaration(d) && d.pos >= fn.pos && d.end <= fn.end);
    if (param !== undefined && sure && shadowed) return false;
    if (param !== undefined) return typedContext(param) || (fn.parameters[0] === param && isTestBody(fn, names));
  }
  return false;
}

function typedContext(param: ParameterDeclaration): boolean {
  const type = param.type;
  if (type === undefined || !isTypeReferenceNode(type)) return false;
  return (isIdentifier(type.typeName) ? type.typeName : type.typeName.right).text === "TestContext";
}

/** A function given to a test call, inline or by the name it is declared with. */
function isTestBody(fn: Fn, names: Names): boolean {
  let top: Node = fn;
  while (top.parent !== undefined && unwrap(top.parent) === fn) top = top.parent;
  if (top.parent !== undefined && isRunnerCall(top.parent, names)) return top.parent.arguments.includes(top as Expression);
  const name = isFunctionDeclaration(fn) ? fn.name?.text : isVariableDeclaration(top.parent) && isIdentifier(top.parent.name) ? top.parent.name.text : undefined;
  if (name === undefined) return false;
  return names.nodes.some((c) => isRunnerCall(c, names) && c.arguments.some((a) => { const u = unwrap(a); return isIdentifier(u) && u.text === name; }));
}
