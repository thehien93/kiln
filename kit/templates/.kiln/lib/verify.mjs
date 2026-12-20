// Runs the verification tiers V1 to V4 (spec 2, 7.4). Started by scripts/verify.
//
// - No git, no network, no package other than Node built-ins: it runs in a checkout without .git,
//   read-only except the project's writable_paths. It writes only to $KILN_EVIDENCE_DIR.
// - Order: make -f Makefile setup-generate, then V1, V2, V3, V4. It stops at the first failing tier; the
//   tiers after it are written as "skipped". A failure of setup-generate is reported as a V1 failure whose
//   summary starts with "setup-generate failed" (the result schema has no setup tier).
// - A required tier without commands in .kiln/checks.json fails. V2 to V4 are only skipped when the file
//   says {"off": "<reason>"}; V1 cannot be off (it carries docs-lint, the secret scan and the other
//   built-in checks). The engine does not count a skipped tier as passed.
// - V2 also runs the built-in arch rules when .kiln/arch-rules.json exists (kit/lint-scaffolds/README.md); with
//   that file, a V2 without commands passes on the rules alone.
// - The exit code is the verdict and starts as failure. It becomes 0 only after a passing verify.json has
//   been written AND read back. Every error path (cannot write, evidence dir replaced, exception, signal)
//   exits non-zero. SIGKILL cannot be caught; a missing verify.json is a failure to the engine.
// - One run per evidence folder: the engine gives every run a fresh folder, so there is no waiting and no
//   stale-lock recovery. A second run, or a lock left by a killed run, stops with an error.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RULES_FILE, checkArch, formatViolation, parseRules } from "./arch-check.mjs";
import { lintDocs } from "./docs-lint.mjs";
import { findMakefileShadows, findPlaceholders } from "./project-checks.mjs";
import { createBudget, runCommand } from "./run-command.mjs";
import { writeVerified } from "./write-result.mjs";
import { ALLOW_FILE, formatFinding, parseAllow, redactPath, scanTree } from "./secret-scan.mjs";

const TIERS = ["V1", "V2", "V3", "V4"];
const MAKE = ["make", "-f", "Makefile"];
const MAX_SUMMARY = 4000;
const MAX_CONFIG_BYTES = 65536;
const MAX_LOG_LINES = 200;
const BASE_ENV = [
  "PATH", "HOME", "LANG", "LC_ALL", "TERM", "TMPDIR", "CI", "KILN_EVIDENCE_DIR", "PORT", "DATABASE_URL",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "npm_config_cache",
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const evidenceDir = process.env.KILN_EVIDENCE_DIR ?? "";
const lockPath = join(evidenceDir, "verify.lock");
const resultPath = join(evidenceDir, "verify.json");
const state = { done: [], current: null, child: null, finished: false, locked: false, verified: false };
const budget = createBudget();

process.exitCode = 1;
process.on("exit", (code) => {
  if (code === 0 && !state.verified) process.exitCode = 1; // backstop: 0 only for a written, read-back pass
});

function clean(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, MAX_SUMMARY);
}

/** Write verify.json, read it back, and return passed. Throws when the file cannot be trusted. */
function writeResult() {
  const fails = state.done.filter((t) => t.status === "fail").length;
  const passes = state.done.filter((t) => t.status === "pass").length;
  const passed = fails === 0 && passes > 0;
  writeVerified(evidenceDir, { passed, tiers: state.done });
  return passed;
}

function releaseLock() {
  if (!state.locked) return;
  try {
    unlinkSync(lockPath);
  } catch {
    // the evidence dir is gone: the run already fails
  }
}

function skipRemaining(reason) {
  for (const tier of TIERS) {
    if (!state.done.some((t) => t.tier === tier)) state.done.push({ tier, status: "skipped", summary: clean(reason) });
  }
}

function record(tier, status, summary) {
  state.done.push({ tier, status, summary: clean(summary) });
}

function exit(code) {
  releaseLock();
  process.exit(code);
}

function finish(reasonForSkips) {
  if (state.finished) return;
  state.finished = true;
  skipRemaining(reasonForSkips);
  let passed;
  try {
    passed = writeResult();
  } catch (error) {
    process.stderr.write(`verify: cannot write verify.json: ${error.message}\n`);
    return exit(1);
  }
  state.verified = true;
  exit(passed ? 0 : 1);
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
  record(state.current ?? "V1", "fail", summary);
  skipRemaining(`not run: ${summary}`);
  try {
    writeResult();
  } catch (error) {
    process.stderr.write(`verify: cannot write verify.json: ${error.message}\n`);
  }
  exit(code);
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
  const text = readFileSync(join(root, ".kiln", "checks.json"), "utf8");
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
    if (tier === "V1" && off) throw bad("V1 cannot be off: it carries docs-lint, the secret scan and the other built-in checks");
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

function run(argv, logName, env) {
  return runCommand(argv, { cwd: root, env, logPath: join(evidenceDir, logName), budget, onChild: (c) => { state.child = c; } });
}

function builtinMakefiles() {
  const problems = findMakefileShadows(root);
  return problems.length === 0 ? null : `makefile: ${problems.join("; ")}`;
}

function builtinPlaceholders() {
  const found = findPlaceholders(root);
  if (found.length === 0) return null;
  return `placeholders left from the template (REPLACE-...): ${found.slice(0, 10).map((f) => `${f.path}:${f.line}`).join(", ")}`;
}

function builtinDocsLint() {
  const problems = lintDocs(root).map((p) => ({ ...p, path: redactPath(p.path) }));
  const lines = problems.slice(0, MAX_LOG_LINES).map((p) => `${p.path}: ${p.rule}: ${p.message}\n`);
  writeFileSync(join(evidenceDir, "V1-docs-lint.log"), lines.join(""));
  if (problems.length === 0) return null;
  return `docs-lint: ${problems.length} problems: ${problems.slice(0, 10).map((p) => `${p.path} ${p.rule}`).join("; ")}`;
}

/** V2: forbidden import edges from .kiln/arch-rules.json. Returns null when there is no rules file, else {problem}. */
function builtinArchRules() {
  let text;
  try {
    text = readFileSync(join(root, RULES_FILE), "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? null : { problem: `arch-rules: cannot read ${RULES_FILE}: ${error.message}` };
  }
  try {
    const { violations, scanned } = checkArch(root, parseRules(text));
    const lines = violations.slice(0, MAX_LOG_LINES).map((v) => formatViolation({ ...v, file: redactPath(v.file) }));
    writeFileSync(join(evidenceDir, "V2-arch-rules.log"), `${lines.join("\n")}\nchecked ${scanned} files\n`);
    if (violations.length === 0) return { problem: null };
    return { problem: `arch-rules: ${violations.length} violations: ${lines.slice(0, 10).join("; ")}` };
  } catch (error) {
    return { problem: `arch-rules: ${error.message}` };
  }
}

function builtinSecretScan(config) {
  let allow = [];
  try {
    allow = parseAllow(readFileSync(join(root, ALLOW_FILE), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") return `secret-scan: ${error.message}`;
  }
  const { findings, scanned } = scanTree(root, { allow, skip: config.dependencyPaths });
  const lines = findings.slice(0, MAX_LOG_LINES).map(formatFinding);
  writeFileSync(join(evidenceDir, "V1-secret-scan.log"), `${lines.join("\n")}\nscanned ${scanned} files\n`);
  if (findings.length === 0) return null;
  return `secret-scan: ${findings.length} findings: ${findings.slice(0, 10).map(formatFinding).join("; ")}`;
}

async function runTier(tier, config, env) {
  state.current = tier;
  const cfg = config.tiers[tier];
  if (cfg?.off !== undefined) return record(tier, "skipped", `off: ${cfg.off}`);
  if (tier === "V1") {
    const problem = builtinMakefiles() ?? builtinPlaceholders() ?? builtinDocsLint() ?? builtinSecretScan(config);
    if (problem !== null) return record(tier, "fail", problem);
  }
  let archRan = false;
  if (tier === "V2") {
    const arch = builtinArchRules();
    if (arch?.problem) return record(tier, "fail", arch.problem);
    archRan = arch !== null;
  }
  const commands = cfg?.commands ?? [];
  if (commands.length === 0 && archRan) return record(tier, "pass", "arch rules passed");
  if (commands.length === 0) {
    return record(tier, "fail", `${tier} is required but has no commands: configure it in .kiln/checks.json (docs/runbooks/verify.md)`);
  }
  for (const [i, argv] of commands.entries()) {
    const result = await run(argv, `${tier}-${i + 1}.log`, env);
    if (result.code !== 0) {
      return record(tier, "fail", `${tier} command ${i + 1} of ${commands.length} failed (${result.detail}): ${argv.join(" ")}; log ${tier}-${i + 1}.log`);
    }
  }
  return record(tier, "pass", `${commands.length} command${commands.length === 1 ? "" : "s"} passed${archRan ? ", arch rules passed" : ""}`);
}

/** One run per evidence folder, and no stale verify.json. Exits 2 with a message when it cannot. */
function claimEvidenceDir() {
  const fail = (message) => {
    process.stderr.write(`verify: ${message}\n`);
    process.exit(2);
  };
  if (evidenceDir === "") fail("KILN_EVIDENCE_DIR is not set, there is nowhere to write verify.json");
  try {
    mkdirSync(evidenceDir, { recursive: true });
  } catch (error) {
    fail(`cannot create KILN_EVIDENCE_DIR: ${error.message}`);
  }
  try {
    closeSync(openSync(lockPath, "wx"));
    state.locked = true;
  } catch (error) {
    fail(
      error.code === "EEXIST"
        ? "another verify run uses this KILN_EVIDENCE_DIR, or a killed run left verify.lock. The engine gives every run a fresh folder, so this run does not wait and does not recover a stale lock."
        : `cannot lock KILN_EVIDENCE_DIR: ${error.message}`,
    );
  }
  try {
    rmSync(resultPath, { force: true });
    if (existsSync(resultPath)) throw new Error("still exists");
  } catch (error) {
    releaseLock();
    fail(`cannot remove a stale verify.json: ${error.message}`);
  }
}

async function main() {
  claimEvidenceDir();
  state.current = "V1";
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    record("V1", "fail", `cannot read .kiln/checks.json: ${error.message}`);
    return finish("not run: V1 failed");
  }
  const env = childEnv(config.env);
  const generate = await run([...MAKE, "setup-generate"], "setup-generate.log", env);
  if (generate.code !== 0) {
    const missing = generate.code === 127 ? ' ("make" is missing or not on PATH)' : "";
    record("V1", "fail", `setup-generate failed (${generate.detail})${missing}; log setup-generate.log`);
    return finish("not run: setup-generate failed");
  }
  for (const tier of TIERS) {
    await runTier(tier, config, env);
    if (state.done.at(-1)?.status === "fail") return finish(`not run: ${tier} failed`);
  }
  return finish("not run");
}

await main();
