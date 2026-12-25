import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { SyntaxKind } from "typescript/unstable/ast";
import type { Node } from "typescript/unstable/ast";
import { descendants, withParsed } from "./parse.ts";

// Ratchet (#189, lesson AJ): every start of an agent goes through `aroundAgentRun` (run/dossier-guard.ts), which looks at the dossier
// before and after it. A call of `agent.run`, `port.evaluate` or `port.reviewContract` that is not inside the function given to
// `aroundAgentRun` is a way round the check. No exceptions: a new kind of run wraps its call the same way. The dossier snapshot in run/
// and checkpoint/ must be the asynchronous one: a synchronous read of a large dossier stops the renewal of the lease and the lock (AM).
// Test files are not scanned.
const ROOT = new URL("../../../", import.meta.url).pathname;
const SPAWNERS: Readonly<Record<string, readonly string[]>> = { agent: ["run"], port: ["evaluate", "reviewContract"] };
const SYNC_SNAPSHOT_DIRS = ["engine/src/run/", "engine/src/checkpoint/"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

const textOf = (n: Node): string => (n as { text?: string }).text ?? "";
const parentOf = (n: Node): Node | undefined => (n as { parent?: Node }).parent;
const FUNCTIONS = new Set<SyntaxKind>([SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression]);

/** The files with a spawn call outside `aroundAgentRun`, and the files with a call of the synchronous snapshot where it is not allowed. */
export function offenders(list: readonly string[], text: (rel: string) => string): { unguarded: string[]; sync: string[] } {
  const found = withParsed(list.map(text), (parsed) => {
    let unguarded = false;
    let sync = false;
    for (const n of descendants(parsed.file)) {
      if (n.kind !== SyntaxKind.CallExpression) continue;
      const callee = (n as unknown as { expression: Node }).expression;
      if (callee.kind === SyntaxKind.Identifier && textOf(callee) === "snapshotDossier") sync = true;
      if (callee.kind === SyntaxKind.PropertyAccessExpression && textOf((callee as unknown as { name: Node }).name) === "snapshotDossier") sync = true;
      if (callee.kind !== SyntaxKind.PropertyAccessExpression) continue;
      const recv = (callee as unknown as { expression: Node }).expression;
      const name = textOf((callee as unknown as { name: Node }).name);
      if (recv.kind !== SyntaxKind.Identifier || !(SPAWNERS[textOf(recv)] ?? []).includes(name)) continue;
      let guarded = false;
      for (let p = parentOf(n); p !== undefined && !guarded; p = parentOf(p)) {
        const outer = parentOf(p);
        guarded = FUNCTIONS.has(p.kind) && outer !== undefined && outer.kind === SyntaxKind.CallExpression && textOf((outer as unknown as { expression: Node }).expression) === "aroundAgentRun";
      }
      if (!guarded) unguarded = true;
    }
    return { unguarded, sync };
  });
  return {
    unguarded: list.filter((_r, i) => found[i]?.unguarded === true),
    sync: list.filter((r, i) => found[i]?.sync === true && SYNC_SNAPSHOT_DIRS.some((d) => r.startsWith(d))),
  };
}

const files = sources(join(ROOT, "engine/src")).map((p) => relative(ROOT, p));

test("every agent, evaluator and contract review call is inside aroundAgentRun, and run/ and checkpoint/ read the dossier asynchronously", () => {
  assert.deepEqual(offenders(files, (rel) => readFileSync(join(ROOT, rel), "utf8")), { unguarded: [], sync: [] });
});

test("the scan sees the real calls (an empty scan would pass)", () => {
  const guarded = readFileSync(join(ROOT, "engine/src/run/agent.ts"), "utf8");
  assert.match(guarded, /aroundAgentRun\(d, \{[^}]*\}, \(\) => agent\.run\(input\)\)/);
  assert.equal(files.includes("engine/src/run/evaluate-step.ts") && files.includes("engine/src/run/contract-review.ts"), true);
});

test("a planted call outside the guard is found, a wrapped one and a lookalike are not", () => {
  const planted: Record<string, string> = {
    "engine/src/run/a.ts": "const r = await agent.run(input);",
    "engine/src/run/b.ts": "const r = await aroundAgentRun(d, x, () => agent.run(input));",
    "engine/src/run/c.ts": "await abortable(d, port.evaluate(req), 5);",
    "engine/src/run/d.ts": "await aroundAgentRun(d, x, async () => { const k = 1; return port.reviewContract(req); });",
    "engine/src/run/e.ts": "await api.reviewContract(req); await other.run(1); await agent.runner(2);",
    "engine/src/run/f.ts": "const f = () => port.evaluate(req); await aroundAgentRun(d, x, g);",
    "engine/src/run/g.ts": "const s = snapshotDossier(d);",
    "engine/src/run/i.ts": "const s = (await import('x')).snapshotDossier(d);",
    "engine/src/dossier/h.ts": "const s = snapshotDossier(d);",
  };
  assert.deepEqual(offenders(Object.keys(planted), (rel) => planted[rel]!), { unguarded: ["engine/src/run/a.ts", "engine/src/run/c.ts", "engine/src/run/f.ts"], sync: ["engine/src/run/g.ts", "engine/src/run/i.ts"] });
});
