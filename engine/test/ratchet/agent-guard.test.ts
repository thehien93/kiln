import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { SyntaxKind } from "typescript/unstable/ast";
import type { Node } from "typescript/unstable/ast";
import { descendants, withParsed } from "./parse.ts";

// Ratchet (#189, lessons AJ and AM): every start of an agent goes through `aroundAgentRun` (run/dossier-guard.ts), which looks at the
// dossier before and after it. This is held by TYPES, not by names: `GuardedAgent.run`, `EvaluatorPort.evaluate` and
// `EvaluatorPort.reviewContract` (run/types.ts) take a `Proof` (run/dossier-proof.ts) as a required argument, and only `makeProof`
// makes one. So a call by any spelling (`const { run } = agent`, `d.agent["run"]()`) without the guard does not compile. What is left to
// scan is whatever could make a proof or reach the adapters round the types: the name `makeProof`, a cast to `Proof`, a use of the adapter
// factories in run/, `acceptDossier` (only `kiln resume` may accept a difference), and a synchronous dossier snapshot in run/ and
// checkpoint/ (it stops the renewal of the lease and the lock). Test files are not scanned.
const ROOT = new URL("../../../", import.meta.url).pathname;

/** name -> the files that may use it (a file of the list may also be named by any other file only in a test). */
const ONLY_IN: Readonly<Record<string, readonly string[]>> = {
  makeProof: ["engine/src/run/dossier-proof.ts", "engine/src/run/dossier-guard.ts"],
  acceptDossier: ["engine/src/cli/resume-task.ts", "engine/src/checkpoint/dossier-expected.ts", "engine/src/checkpoint/index.ts"],
};
// The adapters are built in one place of run/; the child process of the docker kill test builds one too.
const ADAPTER_FACTORIES = ["createClaudeRunner", "createCodexRunner"];
const ADAPTER_USERS = ["engine/src/run/runtime.ts", "engine/src/run/kill-child.ts"];
const SYNC_SNAPSHOT_DIRS = ["engine/src/run/", "engine/src/checkpoint/"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

const textOf = (n: Node): string => (n as { text?: string }).text ?? "";
const NAMES = new Set<SyntaxKind>([SyntaxKind.Identifier, SyntaxKind.StringLiteral, SyntaxKind.NoSubstitutionTemplateLiteral]);

export type Offenders = { names: string[]; proofCast: string[]; forged: string[]; adapter: string[]; sync: string[] };

const STARTERS = /(^|\.|\[\s*["'])(run|evaluate|reviewContract)(["']\s*\])?\s*$/;
const BLIND = /^\s*(never|any|unknown)\s*$/;

/** A cast to never, any or unknown (the first step of `as unknown as`) inside the arguments of a call that starts an agent: a proof made by a cast. */
function forgesProof(call: Node, text: string): boolean {
  const kids: Node[] = [];
  call.forEachChild((c) => { kids.push(c); return undefined; });
  const [callee, ...args] = kids;
  if (callee === undefined || !STARTERS.test(text.slice(callee.pos, callee.end).trim())) return false;
  return args.some((a) => descendants(a).some((n) => (n.kind === SyntaxKind.AsExpression || n.kind === SyntaxKind.TypeAssertionExpression)
    && BLIND.test(text.slice(((n as unknown as { type?: Node }).type ?? n).pos, ((n as unknown as { type?: Node }).type ?? n).end))));
}

/** Every way round the proof that the scan can see, per file. */
export function offenders(list: readonly string[], text: (rel: string) => string): Offenders {
  const found = withParsed(list.map(text), (parsed) => {
    const names = new Set<string>();
    let proofCast = false;
    let forged = false;
    let adapter = false;
    let sync = false;
    for (const n of descendants(parsed.file)) {
      if (NAMES.has(n.kind)) {
        const t = textOf(n);
        if (Object.hasOwn(ONLY_IN, t)) names.add(t);
        if (ADAPTER_FACTORIES.includes(t)) adapter = true;
        if (t === "snapshotDossier" && n.kind === SyntaxKind.Identifier) sync = true;
      }
      if (n.kind === SyntaxKind.CallExpression && forgesProof(n, parsed.file.text)) forged = true;
      if (n.kind === SyntaxKind.AsExpression || n.kind === SyntaxKind.TypeAssertionExpression || n.kind === SyntaxKind.SatisfiesExpression) {
        const type = (n as unknown as { type?: Node }).type;
        if (type !== undefined && /\b(Proof|GuardedAgent)\b/.test(parsed.file.text.slice(type.pos, type.end))) proofCast = true;
      }
    }
    return { names: [...names], proofCast, forged, adapter, sync };
  });
  const out: Offenders = { names: [], proofCast: [], forged: [], adapter: [], sync: [] };
  list.forEach((rel, i) => {
    const f = found[i]!;
    for (const name of f.names) if (!(ONLY_IN[name] ?? []).includes(rel)) out.names.push(`${rel}: ${name}`);
    if (f.proofCast) out.proofCast.push(rel);
    if (f.forged) out.forged.push(rel);
    if (f.adapter && rel.startsWith("engine/src/run/") && !ADAPTER_USERS.includes(rel)) out.adapter.push(rel);
    if (f.sync && SYNC_SNAPSHOT_DIRS.some((d) => rel.startsWith(d))) out.sync.push(rel);
  });
  return out;
}

const files = sources(join(ROOT, "engine/src")).map((p) => relative(ROOT, p));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const NONE: Offenders = { names: [], proofCast: [], forged: [], adapter: [], sync: [] };

test("nothing makes a proof but the guard, nothing casts to one, only `kiln resume` accepts a difference, the adapters are built in one place, and run/ reads the dossier asynchronously", () => {
  assert.deepEqual(offenders(files, read), NONE);
});

test("the three calls that start an agent take the proof as a required argument (the types do the rest)", () => {
  const types = read("engine/src/run/types.ts");
  assert.match(types, /\n\s*evaluate\(req: \{[^\n]*\}, proof: Proof\): Promise</);
  assert.match(types, /\n\s*reviewContract\(req: \{[^\n]*\}, proof: Proof\): Promise</);
  assert.match(types, /type GuardedAgent = Omit<AgentRunner, "run"> & \{ run\(input: RunInput, proof: Proof\): Promise<RunResult> \}/);
  assert.match(types, /makeAgent: \(exec: ExecFn\) => GuardedAgent;/);
  assert.match(read("engine/src/run/dossier-proof.ts"), /#runId/, "the proof type is nominal (a private field) and carries its run, so no other object has it");
});

test("the three callers pass the proof they were given, and the guard is the one that makes it", () => {
  assert.match(read("engine/src/run/agent.ts"), /aroundAgentRun\(d, \{[^}]*\}, \(proof\) => \{ proof\.assertFor\(req\.runId\); return agent\.run\(input, proof\); \}\)/);
  assert.match(read("engine/src/run/evaluate-step.ts"), /aroundAgentRun\(d, \{[^}]*\}, \(proof\) => \{ proof\.assertFor\(run\.id\); return port\.evaluate\(/);
  assert.match(read("engine/src/run/contract-review.ts"), /aroundAgentRun\(d, \{[^}]*\}, \(proof\) => \{ proof\.assertFor\(run\.id\); return port\.reviewContract\(/);
  assert.match(read("engine/src/run/dossier-guard.ts"), /fn\(makeProof\(run\.runId\)\)/);
});

test("planted ways round the proof are found, lookalikes and the owners are not", () => {
  const planted: Record<string, string> = {
    "engine/src/run/a.ts": "const p = makeProof(); agent.run(input, p);",
    "engine/src/run/b.ts": 'import { makeProof as m } from "./dossier-proof.ts";',
    "engine/src/run/c.ts": 'const p = proofs["makeProof"]();',
    "engine/src/run/d.ts": "const p = {} as Proof;",
    "engine/src/run/e.ts": "const p = <Proof>{};",
    "engine/src/run/f.ts": "const a = x as unknown as GuardedAgent;",
    "engine/src/run/g.ts": "await acceptDossier(store, d, r);",
    "engine/src/run/h.ts": "const r = createClaudeRunner(o);",
    "engine/src/run/runtime.ts": "const r = createClaudeRunner(o); const q = createCodexRunner(o);",
    "engine/src/run/i.ts": "const s = snapshotDossier(d);",
    "engine/src/dossier/j.ts": "const s = snapshotDossier(d);",
    "engine/src/run/dossier-guard.ts": "fn(makeProof(1));",
    "engine/src/cli/resume-task.ts": "await acceptDossier(a, b, c);",
    "engine/src/run/k.ts": "const ok = 'proof' + makeProofs() + myacceptDossier; // makeProof acceptDossier",
    "engine/src/cli/m.ts": "await agent.run(input, {} as never);",
    "engine/src/start/n.ts": "await port.evaluate(req, x as unknown as Foo);",
    "engine/src/store/o.ts": 'await a["reviewContract"](req, <any>p);',
    "engine/src/store/q.ts": "await agent.run(input as RunInput, proof); const z = y as unknown as Env; fn(a as never);",
    "engine/src/run/l.ts": "const n = x as Promise<number>; const t = (y as RunInput);",
  };
  assert.deepEqual(offenders(Object.keys(planted), (rel) => planted[rel]!), {
    names: ["engine/src/run/a.ts: makeProof", "engine/src/run/b.ts: makeProof", "engine/src/run/c.ts: makeProof", "engine/src/run/g.ts: acceptDossier"],
    proofCast: ["engine/src/run/d.ts", "engine/src/run/e.ts", "engine/src/run/f.ts"],
    forged: ["engine/src/cli/m.ts", "engine/src/start/n.ts", "engine/src/store/o.ts"],
    adapter: ["engine/src/run/h.ts"],
    sync: ["engine/src/run/i.ts"],
  });
});
