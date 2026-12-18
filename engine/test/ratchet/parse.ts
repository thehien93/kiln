// Parses test sources with the TypeScript compiler's own parser (L47), from memory: nothing is read from disk.
// `typescript/unstable/*` may change between versions. The version is pinned by the lockfile, and the ratchet tests
// fail when the API moves, so an upgrade cannot switch the scan off silently.

import type { Node, SourceFile } from "typescript/unstable/ast";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";

const ROOT = "/ratchet";
const CONFIG = `${ROOT}/tsconfig.json`;

export interface Parsed { file: SourceFile; broken: boolean }

/** Calls `visit` for each source, in order, while the compiler is running. A source it cannot load throws. */
export function withParsed<T>(sources: readonly string[], visit: (parsed: Parsed, index: number) => T): T[] {
  const names = sources.map((_s, i) => `s${i}.ts`);
  const files = Object.fromEntries(names.map((name, i) => [`${ROOT}/${name}`, sources[i] as string]));
  const config = JSON.stringify({ compilerOptions: { noLib: true, noResolve: true, types: [] }, files: names });
  const api = new API({ cwd: ROOT, fs: createVirtualFileSystem({ ...files, [CONFIG]: config }) });
  try {
    const project = api.updateSnapshot({ openProjects: [CONFIG] }).getProject(CONFIG);
    if (project === undefined) throw new Error("the TypeScript API did not open the in-memory project");
    return names.map((name, i) => {
      const path = `${ROOT}/${name}`;
      const file = project.program.getSourceFile(path);
      if (file === undefined || file.text !== sources[i]) throw new Error(`the TypeScript API did not return source ${i}`);
      return visit({ file, broken: project.program.getSyntacticDiagnostics(path).length > 0 }, i);
    });
  } finally {
    api.close();
  }
}

/** `node` and everything below it, in source order. */
export function descendants(node: Node): Node[] {
  const out: Node[] = [];
  const walk = (n: Node): void => {
    out.push(n);
    n.forEachChild((child) => { walk(child); return undefined; });
  };
  walk(node);
  return out;
}
