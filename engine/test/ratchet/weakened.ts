// Finds weakened tests (docs/lessons/review-lessons.md G2, L14, L15, L19, L21-L23, L44, L46, L47) with an allow-list:
// the words skip/only/todo may appear in test code only in a few checked forms. It reads the compiler's syntax tree.

import {
  type CallExpression, type Expression, type Node, type ObjectLiteralElementLike, type SourceFile, isBinaryExpression, isBindingElement, isBlock,
  isCallExpression, isComputedPropertyName, isConditionalExpression, isElementAccessExpression, isExpressionStatement, isForOfStatement, isIdentifier, isIfStatement,
  isNewExpression, isNoSubstitutionTemplateLiteral, isNumericLiteral, isObjectLiteralExpression, isPrivateIdentifier, isPropertyAccessExpression,
  isPropertyAssignment, isShorthandPropertyAssignment, isSpreadAssignment, isStringLiteral, isTaggedTemplateExpression, isTemplateExpression, SyntaxKind,
} from "typescript/unstable/ast";
import { type Names, constantOf, isContext, isRunner, isRunnerCall, namesOf, unwrap } from "./names.ts";
import { descendants, withParsed } from "./parse.ts";

export interface Weakened { offset: number; reason: string }
export interface Source { text: string; exceptions?: readonly string[] }
export const DOES_NOT_PARSE = "the file does not parse";

const WORDS: ReadonlySet<string> = new Set(["skip", "only", "todo"]);
const isText = (n: Node): n is Node & { text: string } => isStringLiteral(n) || isNoSubstitutionTemplateLiteral(n);

/** The value of an expression built only from string literals, `+` and templates; undefined when it is not constant. */
function staticText(node: Node): string | undefined {
  const n = unwrap(node);
  if (isText(n)) return n.text;
  if (isBinaryExpression(n) && n.operatorToken.kind === SyntaxKind.PlusToken) {
    const [a, b] = [staticText(n.left), staticText(n.right)];
    return a === undefined || b === undefined ? undefined : a + b;
  }
  if (!isTemplateExpression(n)) return undefined;
  return n.templateSpans.reduce<string | undefined>((text, span) => {
    const value = staticText(span.expression);
    return text === undefined || value === undefined ? undefined : text + value + span.literal.text;
  }, n.head.text);
}

/** Something to read at run time: an identifier that is not a constant of the language (so `true`, `!!1`, `(1)` fail). */
const readsSomething = (node: Node): boolean => descendants(node).some((n) => isIdentifier(n) && !["undefined", "NaN", "Infinity"].includes(n.text));

/** A string with at least one letter: an empty reason, spaces and escapes such as "\t" are no reason. */
const readable = (node: Node): boolean => isText(node) && /\p{L}/u.test(node.text);

/** A skip value is allowed only as `<condition> && "reason"` or `<condition> ? "reason" : false`. */
function conditionalWithReason(value: Node): boolean {
  if (isBinaryExpression(value)) return value.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken && readsSomething(value.left) && readable(unwrap(value.right));
  if (!isConditionalExpression(value)) return false;
  const no = unwrap(value.whenFalse);
  return readsSomething(value.condition) && readable(unwrap(value.whenTrue)) && (no.kind === SyntaxKind.FalseKeyword || (isIdentifier(no) && no.text === "undefined"));
}

interface Scan { names: Names; allowed: Set<Node>; problems: { node: Node; reason: string }[] }

/** The text of a property name; undefined for a key computed at run time. */
function keyText(name: Node): string | undefined {
  if (isComputedPropertyName(name)) return staticText(name.expression);
  return (name as { text?: string }).text;
}

/** A: one entry of a test call's inline options object. A key skip/only/todo needs an allowed value. */
function checkOption(part: ObjectLiteralElementLike, scan: Scan): void {
  const key = isSpreadAssignment(part) || part.name === undefined ? undefined : keyText(part.name);
  if (key === undefined || isSpreadAssignment(part)) { scan.problems.push({ node: part, reason: "spread or computed key in test options" }); return; }
  if (!WORDS.has(key) || part.name === undefined || !(isPropertyAssignment(part) || isShorthandPropertyAssignment(part))) return;
  const given = isPropertyAssignment(part) ? unwrap(part.initializer) : part.name;
  const known = isIdentifier(given) ? constantOf(given.text, scan.names) : undefined;
  const value = known === undefined ? given : unwrap(known.value);
  if (value.kind !== SyntaxKind.FalseKeyword) {
    if (key !== "skip") { scan.problems.push({ node: part.name, reason: `${key} option` }); return; }
    if (!conditionalWithReason(value)) { scan.problems.push({ node: part.name, reason: "skip without a condition and a reason" }); return; }
  }
  const uses = [part.name, isComputedPropertyName(part.name) ? unwrap(part.name.expression) : part.name, given, ...(known === undefined ? [] : [known.declaration.name])];
  for (const n of uses) scan.allowed.add(n);
}

function testCallOptions(call: CallExpression, scan: Scan): void {
  const args = call.arguments.map(unwrap);
  args.forEach((arg, i) => {
    const known = isIdentifier(arg) ? scan.names.declared.get(arg.text) ?? [] : [];
    const isObject = known.some((d) => { const init = (d as { initializer?: Expression }).initializer; return init !== undefined && isObjectLiteralExpression(unwrap(init)); });
    if (isObject || (i === 1 && args.length >= 3 && !isObjectLiteralExpression(arg))) scan.problems.push({ node: arg, reason: "test options not given as an inline object" });
    if (isObjectLiteralExpression(arg)) for (const part of arg.properties) checkOption(part, scan);
  });
}

/** C: `if (<condition>) ctx.skip("reason")`, the first statement of the `if`, where ctx is a test context. */
function guardedContextSkip(call: CallExpression, scan: Scan): void {
  const callee = call.expression;
  if (!isPropertyAccessExpression(callee) || callee.questionDotToken !== undefined || callee.name.text !== "skip" || !isContext(callee.expression, scan.names, true)) return;
  const statement = call.parent;
  if (!isExpressionStatement(statement)) return;
  const body = isBlock(statement.parent) && statement.parent.statements[0] === statement ? statement.parent : statement;
  if (!isIfStatement(body.parent) || body.parent.thenStatement !== body || !readsSomething(body.parent.expression)) return;
  const reason = call.arguments.length === 1 ? unwrap(call.arguments[0] as Expression) : undefined;
  if (reason === undefined || !(readable(reason) || readsSomething(reason)) || !descendants(reason).filter(isText).every(readable)) return;
  scan.allowed.add(callee.name);
}

/** The expressions a callee can stand for: through casts, `,`, `?:`, `||`, `&&`, `??` and `.call`/`.apply`/`.bind`. */
function targets(node: Node): Node[] {
  const n = unwrap(node);
  if (isConditionalExpression(n)) return [...targets(n.whenTrue), ...targets(n.whenFalse)];
  if (isBinaryExpression(n)) return [...targets(n.left), ...targets(n.right)];
  if (isPropertyAccessExpression(n) && ["call", "apply", "bind"].includes(n.name.text)) return [n, ...targets(n.expression)];
  return [n];
}

const keyIsLiteral = (n: Node): boolean => isText(n) || isNumericLiteral(n);

/** What a call runs: its callee and, for `x.call(f)`, the function given first. */
function called(n: Node): Node[] {
  if (isTaggedTemplateExpression(n)) return targets(n.tag);
  if (!isCallExpression(n) && !isNewExpression(n)) return [];
  const callee = targets(n.expression);
  const first = n.arguments?.[0];
  const indirect = callee.some((c) => isPropertyAccessExpression(c) && ["call", "apply", "bind"].includes(c.name.text));
  return indirect && first !== undefined ? [...callee, ...targets(first)] : callee;
}

/** Code in strings and reflection can reach any member. No engine test needs them, so their names are banned (L46, L61). */
const REACHES_ANYTHING: ReadonlySet<string> = new Set(["Reflect", "eval", "Function"]);
const VM_MODULES: ReadonlySet<string> = new Set(["vm", "node:vm"]);

/** The targets of a destructuring assignment (`({ [k]: f } = x)`, `for ({ [k]: f } of xs)`); a declaration has BindingElements. */
function assignmentTarget(n: Node): Node | undefined {
  if (isBinaryExpression(n) && n.operatorToken.kind === SyntaxKind.EqualsToken) return n.left;
  return isForOfStatement(n) ? n.initializer : undefined;
}

function reachesAnything(n: Node, scan: Scan): string | undefined {
  if (isIdentifier(n) && REACHES_ANYTHING.has(n.text)) return `${n.text} in a test`;
  if (isText(n) && VM_MODULES.has(n.text)) return "the vm module in a test";
  if (!isCallExpression(n) || !isPropertyAccessExpression(n.expression)) return undefined;
  const object = unwrap(n.expression.expression);
  const given = n.arguments.map(unwrap).some((a) => isRunner(a, scan.names.runners) || isContext(a, scan.names));
  return isIdentifier(object) && object.text === "Object" && given ? "a test function or context read through Object" : undefined;
}

/** Names that hide a word (L44): chosen at run time for a call, a destructuring, a test function or a test context. */
function runTimeNames(n: Node, scan: Scan): void {
  const reason = reachesAnything(n, scan);
  if (reason !== undefined) scan.problems.push({ node: n, reason });
  const target = assignmentTarget(n);
  const keys = target === undefined ? [] : descendants(target).filter(isComputedPropertyName);
  for (const key of keys) if (keyText(key) === undefined) scan.problems.push({ node: key, reason: "destructuring with a computed key" });
  for (const c of called(n)) {
    if (isElementAccessExpression(c) && !keyIsLiteral(unwrap(c.argumentExpression))) scan.problems.push({ node: c.argumentExpression, reason: "call through a computed member" });
  }
  if (isElementAccessExpression(n)) {
    const object = unwrap(n.expression);
    if (isRunner(object, scan.names.runners) || isContext(object, scan.names)) scan.problems.push({ node: n.argumentExpression, reason: "computed member of a test function or context" });
  }
  if (isBindingElement(n) && n.propertyName !== undefined && keyText(n.propertyName) === undefined) scan.problems.push({ node: n, reason: "destructuring with a computed key" });
}

/** Every use of a word, whatever its spelling: the tree holds decoded names and strings. */
function wordUse(n: Node, text: string): string | undefined {
  if (isIdentifier(n) || isPrivateIdentifier(n)) {
    if (text.slice(n.getStart(), n.end).includes("\\")) return "escape in an identifier";
    const name = n.text.replace(/^#/, "");
    return WORDS.has(name) ? `${name} outside an allowed form` : undefined;
  }
  const value = isText(n) || isBinaryExpression(n) || isTemplateExpression(n) ? staticText(n)?.trim() : undefined;
  return value !== undefined && WORDS.has(value) ? `"${value}" as a string` : undefined;
}

/**
 * Allow-list (L23): in a test file the words `skip`, `only` and `todo` may appear only in the allowed forms (A, the
 * `const` behind A, C). Every other use as a name or as a whole string is a finding, unless its whole trimmed line is
 * a reviewed exception. Words inside comments, regex literals and longer strings are not uses.
 */
function scanFile(file: SourceFile, source: Source): Weakened[] {
  const nodes = descendants(file);
  const scan: Scan = { names: namesOf(nodes), allowed: new Set(), problems: [] };
  for (const n of nodes) {
    if (isRunnerCall(n, scan.names)) testCallOptions(n, scan);
    if (isCallExpression(n)) guardedContextSkip(n, scan);
    runTimeNames(n, scan);
  }
  const words = nodes.filter((n) => !scan.allowed.has(n)).flatMap((node) => { const reason = wordUse(node, source.text); return reason === undefined ? [] : [{ node, reason }]; });
  const lines = source.text.split("\n");
  const out = new Map<number, string>();
  for (const { node, reason } of [...scan.problems, ...words]) {
    const offset = node.getStart();
    if (!out.has(offset) && !(source.exceptions ?? []).includes((lines[lineOf(source.text, offset) - 1] ?? "").trim())) out.set(offset, reason);
  }
  return [...out].map(([offset, reason]) => ({ offset, reason })).sort((x, y) => x.offset - y.offset);
}

/** The findings of each source, in order. A source with a syntax error is a finding, never a clean result. */
export function findWeakened(sources: readonly Source[]): Weakened[][] {
  return withParsed(sources.map((s) => s.text), ({ file, broken }, i) =>
    broken ? [{ offset: 0, reason: DOES_NOT_PARSE }] : scanFile(file, sources[i] as Source));
}

export function lineOf(src: string, offset: number): number {
  return src.slice(0, offset).split("\n").length;
}
