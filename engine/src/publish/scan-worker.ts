// Runs inside a worker thread, never in the engine's own thread: the scanner is
// foreign code, and a regex that backtracks forever would otherwise stop the
// engine while it holds the task lock. The parent terminates this thread on a
// timeout. Nothing here is imported by the engine.
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";

interface Init {
  modulePath: string;
  exportName: string;
  allow?: unknown;
}

const init = workerData as Init;
const port = parentPort!;
let scan: ((text: string, options: { path: string; allow?: unknown }) => unknown) | undefined;

try {
  const mod = (await import(pathToFileURL(init.modulePath).href)) as Record<string, unknown>;
  const fn = mod[init.exportName];
  if (typeof fn !== "function") throw new Error("export is not a function");
  scan = fn as typeof scan;
  port.postMessage({ type: "ready" });
} catch {
  port.postMessage({ type: "init-failed" });
}

port.on("message", async (m: { id: number; text: string; path: string }) => {
  if (!scan) return;
  let findings: unknown;
  try {
    findings = await scan(m.text, init.allow === undefined ? { path: m.path } : { path: m.path, allow: init.allow });
  } catch {
    port.postMessage({ type: "threw", id: m.id });
    return;
  }
  try {
    port.postMessage({ type: "result", id: m.id, findings });
  } catch {
    // Not structured-cloneable (a function, a cyclic proxy...): not a list of findings.
    port.postMessage({ type: "garbage", id: m.id });
  }
});
