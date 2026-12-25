// Runs one suite of the growth measurement in its own process, so that a scan that does not return (a rule that is really
// quadratic) can be killed by the parent. Protocol on stdout, one line each: `ready`, `step<TAB>name<TAB>bytes` before every
// scan, then `bad<TAB>message` or `done`.
import { writeSync } from "node:fs";
import { redactPath, scanText } from "../../../kit/templates/.kiln/lib/secret-scan.mjs";
import { adversarialInputs, growthRatios, repeatTo } from "./cpu-growth.ts";

type Inputs = (bytes: number) => [string, string][];
const pem: Inputs = (bytes) => [["pem", `-----BEGIN PRIVATE KEY-----${"a: ".repeat(Math.round(bytes / 3))}!`]];
const busy = (adds: number): number => { let x = 0; for (let i = 0; i < adds; i++) x += i; return x; };

// Self-tests of the runner: the first is quadratic (1.5e9 additions at 64 KiB), the second never returns from 64 KiB on.
const SUITES: Record<string, { scan: (text: string) => void; inputs: Inputs }> = {
  rules: { scan: (text) => { scanText(text, { path: "adversarial.txt" }); }, inputs: adversarialInputs },
  pem: { scan: (text) => { scanText(text); }, inputs: pem },
  "redact-path": {
    scan: (text) => { redactPath(text); },
    inputs: (bytes) => [["pem path", `-----BEGIN PRIVATE KEY-----${"a: ".repeat(Math.round(bytes / 3))}!`], ["token prefix", repeatTo("ghp_", bytes)]],
  },
  "selftest-quadratic": { scan: (text) => { busy(Math.pow(text.length, 2) * 0.35); }, inputs: (bytes) => [["selftest-quadratic", "x".repeat(bytes)]] },
  "selftest-stuck": { scan: (text) => { busy(2e7); if (text.length >= 64 * 1024) for (;;); }, inputs: (bytes) => [["selftest-stuck", "x".repeat(bytes)]] },
};

const suite = SUITES[process.argv[2] ?? ""];
if (suite === undefined) throw new Error(`unknown suite ${process.argv[2]}`);
const emit = (line: string): void => { writeSync(1, `${line}\n`); };
emit("ready");
const bad = growthRatios(suite.scan, suite.inputs, { emit, stopAtFirst: true });
emit(bad.length > 0 ? `bad\t${bad[0]}` : "done");
