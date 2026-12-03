// Runs the verification tiers V1 to V4 (spec 2, 7.4). Started by scripts/verify.
//
// - No git, no network, no package other than Node built-ins: it runs in a checkout without .git,
//   read-only except the project's writable_paths. It writes only to $KILN_EVIDENCE_DIR.
// - Order: make setup-generate, then V1, V2, V3, V4. It stops at the first failing tier; the tiers after
//   it are written as "skipped". A failure of setup-generate is reported as a V1 failure whose summary
//   starts with "setup-generate failed" (the result schema has no setup tier).
// - A required tier without commands in .kiln/checks.json fails. A tier is only skipped when the file
//   says {"off": "<reason>"}; the engine does not count a skipped tier as passed.
// - verify.json is written on every path: tier failure, a crashing command, an exception, SIGINT,
//   SIGTERM or SIGHUP. The exit code is 0 exactly when verify.json says passed. SIGKILL cannot be caught.

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lintDocs } from "./docs-lint.mjs";
import { ALLOW_FILE, formatFinding, parseAllow, scanTree } from "./secret-scan.mjs";

const TIERS = ["V1", "V2", "V3", "V4"];
const MAX_SUMMARY = 4000;
const MAX_CONFIG_BYTES = 65536;
const BASE_ENV = [
  "PATH", "HOME", "LANG", "LC_ALL", "TERM", "TMPDIR", "CI", "KILN_EVIDENCE_DIR", "PORT", "DATABASE_URL",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "npm_config_cache",
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const evidenceDir = process.env.KILN_EVIDENCE_DIR ?? "";
const state = { done: [], current: null, child: null, finished: false };

function clean(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, MAX_SUMMARY);
}

function writeResult() {
  const fails = state.done.filter((t) => t.status === "fail").length;
  const passes = state.done.filter((t) => t.status === "pass").length;
  const passed = fails === 0 && passes > 0;
  const tmp = join(evidenceDir, `verify.json.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify({ passed, tiers: state.done }, null, 2)}\n`);
  renameSync(tmp, join(evidenceDir, "verify.json"));
  return passed;
}

function skipRemaining(reason) {
  for (const tier of TIERS) {
    if (!state.done.some((t) => t.tier === tier)) state.done.push({ tier, status: "skipped", summary: clean(reason) });
  }
}

function record(tier, status, summary) {
  state.done.push({ tier, status, summary: clean(summary) });
}

function finish(reasonForSkips) {
  if (state.finished) return;
  state.finished = true;
  skipRemaining(reasonForSkips);
  process.exit(writeResult() ? 0 : 1);
}

function abort(summary, code) {
  if (state.finished) return;
  state.finished = true;
  if (state.child?.pid !== undefined) {
    try {
      process.kill(-state.child.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  if (state.current !== null) record(state.current, "fail", summary);
  else record("V1", "fail", summary);
  skipRemaining(`not run: ${summary}`);
  try {
    writeResult();
  } catch (error) {
    process.stderr.write(`verify: cannot write verify.json: ${error.message}\n`);
  }
  process.exit(code);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => abort(`interrupted by ${sig}`, 128 + constants.signals[sig]));
}
process.on("uncaughtException", (error) => abort(`crashed: ${error.message}`, 1));
process.on("unhandledRejection", (error) => abort(`crashed: ${error instanceof Error ? error.message : String(error)}`, 1));

function isArgv(v) {
  return Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === "string" && a !== "");
}

function loadConfig() {
  const file = join(root, ".kiln", "checks.json");
  const text = readFileSync(file, "utf8");
  if (text.length > MAX_CONFIG_BYTES) throw new Error(".kiln/checks.json is too large");
  const data = JSON.parse(text);
  const bad = (m) => new Error(`.kiln/checks.json: ${m}`);
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw bad("must be an object");
  for (const k of Object.keys(data)) {
    if (!["version", "tiers", "dependency_paths", "env_passthrough"].includes(k)) throw bad(`unknown key "${k}"`);
  }
  if (data.version !== 1) throw bad("version must be 1");
  if (typeof data.tiers !== "object" || data.tiers === null) throw bad("tiers must be an object");
  for (const [tier, cfg] of Object.entries(data.tiers)) {
    if (!TIERS.includes(tier)) throw bad(`unknown tier "${tier}"`);
    const keys = Object.keys(cfg ?? {});
    const off = keys.length === 1 && keys[0] === "off" && typeof cfg.off === "string" && cfg.off.trim() !== "";
    const cmds = keys.length === 1 && keys[0] === "commands" && Array.isArray(cfg.commands) && cfg.commands.every(isArgv);
    if (!off && !cmds) throw bad(`${tier} must be {"commands": [[argv...], ...]} or {"off": "<reason>"}`);
  }
  for (const key of ["dependency_paths", "env_passthrough"]) {
    const v = data[key] ?? [];
    if (!Array.isArray(v) || !v.every((s) => typeof s === "string" && s !== "")) throw bad(`${key} must be a list of strings`);
  }
  return { tiers: data.tiers, dependencyPaths: data.dependency_paths ?? [], env: data.env_passthrough ?? [] };
}

function childEnv(extraNames) {
  const env = {};
  for (const name of [...BASE_ENV, ...extraNames]) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

/** Run argv in the project root with an explicit env; stdout and stderr go to a log in the evidence dir. */
function runCommand(argv, logName, env) {
  const log = openSync(join(evidenceDir, logName), "w");
  return new Promise((done) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: root, env, stdio: ["ignore", log, log], detached: true });
    state.child = child;
    let ended = false;
    const end = (result) => {
      if (ended) return; // a failed spawn emits both "error" and "close"
      ended = true;
      state.child = null;
      closeSync(log);
      done(result);
    };
    child.on("error", (error) => end({ code: 127, detail: `could not start: ${error.code ?? error.message}` }));
    child.on("close", (code, signal) => end({ code: code ?? 128, detail: signal ? `killed by ${signal}` : `exit ${code}` }));
  });
}

function builtinDocsLint() {
  const problems = lintDocs(root);
  writeFileSync(join(evidenceDir, "V1-docs-lint.log"), problems.map((p) => `${p.path}: ${p.rule}: ${p.message}\n`).join(""));
  if (problems.length === 0) return null;
  const list = problems.slice(0, 10).map((p) => `${p.path} ${p.rule}`).join("; ");
  return `docs-lint: ${problems.length} problems: ${list}`;
}

function builtinSecretScan(config) {
  let allow = [];
  try {
    allow = parseAllow(readFileSync(join(root, ALLOW_FILE), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") return `secret-scan: ${error.message}`;
  }
  const { findings, skipped, scanned } = scanTree(root, { allow, skip: config.dependencyPaths });
  const lines = [...skipped.map((s) => `skipped ${s.path} (${s.reason})`), ...findings.map(formatFinding)];
  writeFileSync(join(evidenceDir, "V1-secret-scan.log"), `${lines.join("\n")}\nscanned ${scanned} files\n`);
  if (findings.length === 0) return null;
  return `secret-scan: ${findings.length} findings: ${findings.slice(0, 10).map(formatFinding).join("; ")}`;
}

async function runTier(tier, config, env) {
  state.current = tier;
  const cfg = config.tiers[tier];
  if (cfg?.off !== undefined) return record(tier, "skipped", `off: ${cfg.off}`);
  if (tier === "V1") {
    const problem = builtinDocsLint() ?? builtinSecretScan(config);
    if (problem !== null) return record(tier, "fail", problem);
  }
  const commands = cfg?.commands ?? [];
  if (commands.length === 0) {
    return record(tier, "fail", `${tier} is required but has no commands: configure it in .kiln/checks.json (docs/runbooks/verify.md)`);
  }
  for (const [i, argv] of commands.entries()) {
    const result = await runCommand(argv, `${tier}-${i + 1}.log`, env);
    if (result.code !== 0) {
      return record(tier, "fail", `${tier} command ${i + 1} of ${commands.length} failed (${result.detail}): ${argv.join(" ")}; log ${tier}-${i + 1}.log`);
    }
  }
  return record(tier, "pass", `${commands.length} command${commands.length === 1 ? "" : "s"} passed`);
}

async function main() {
  if (evidenceDir === "") {
    process.stderr.write("verify: KILN_EVIDENCE_DIR is not set, there is nowhere to write verify.json\n");
    process.exit(2);
  }
  try {
    mkdirSync(evidenceDir, { recursive: true });
  } catch (error) {
    process.stderr.write(`verify: cannot create KILN_EVIDENCE_DIR: ${error.message}\n`);
    process.exit(2);
  }
  state.current = "V1";
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    record("V1", "fail", `cannot read .kiln/checks.json: ${error.message}`);
    return finish("not run: V1 failed");
  }
  const env = childEnv(config.env);
  const generate = await runCommand(["make", "setup-generate"], "setup-generate.log", env);
  if (generate.code !== 0) {
    record("V1", "fail", `setup-generate failed (${generate.detail}); log setup-generate.log`);
    return finish("not run: setup-generate failed");
  }
  for (const tier of TIERS) {
    await runTier(tier, config, env);
    if (state.done.at(-1)?.status === "fail") return finish(`not run: ${tier} failed`);
  }
  return finish("not run");
}

await main();
