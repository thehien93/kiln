import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { lintDocs } from "../../../kit/templates/.kiln/lib/docs-lint.mjs";
import { fingerprint, parseAllow, redactPath, scanText, scanTree } from "../../../kit/templates/.kiln/lib/secret-scan.mjs";
import type { Project } from "./helpers.ts";
import { configure, fakeSecrets, installKit, passingChecks, runVerify, spawnVerify, write } from "./helpers.ts";

function withProject(fn: (p: Project) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const p = installKit();
    try {
      await fn(p);
    } finally {
      p.cleanup();
    }
  };
}

const node = (code: string): string[] => ["node", "-e", code];
const secrets = fakeSecrets();
const token = secrets["github-token"] as string;

function withV2(p: Project, commands: string[][]): void {
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V2 = { commands };
  configure(p, checks);
}

// 1. A verdict is never 0 unless a passing verify.json was written and read back.
test("an evidence dir replaced by a file during the run is a failure, with a passing or a failing tier", withProject((p) => {
  const replace = node(`const fs = require("fs"); const d = process.env.KILN_EVIDENCE_DIR; fs.rmSync(d, { recursive: true }); fs.writeFileSync(d, "x")`);
  withV2(p, [replace]);
  const pass = spawnVerify(p);
  assert.notEqual(pass.status, 0, "a run whose pass could not be recorded must not exit 0");
  assert.equal(lstatSync(p.evidence).isFile(), true);
}));

test("a failing tier with an unwritable evidence dir still exits non-zero", withProject((p) => {
  withV2(p, [node(`const fs = require("fs"); const d = process.env.KILN_EVIDENCE_DIR; fs.rmSync(d, { recursive: true }); fs.writeFileSync(d, "x"); process.exit(1)`)]);
  assert.notEqual(spawnVerify(p).status, 0);
}));

test("a stale verify.json is removed before the first tier runs", withProject((p) => {
  const seen = join(p.root, ".cache", "seen.txt");
  mkdirSync(join(p.root, ".cache"));
  mkdirSync(p.evidence);
  writeFileSync(join(p.evidence, "verify.json"), JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }] }));
  withV2(p, [node(`require("fs").writeFileSync(${JSON.stringify(seen)}, String(require("fs").existsSync(process.env.KILN_EVIDENCE_DIR + "/verify.json")))`)]);
  assert.equal(runVerify(p).code, 0);
  assert.equal(readFileSync(seen, "utf8"), "false");
}));

test("a stale verify.json that cannot be removed stops the run with a non-zero exit", withProject((p) => {
  configure(p);
  mkdirSync(join(p.evidence, "verify.json"), { recursive: true }); // a directory cannot be removed like a file
  const r = spawnVerify(p);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /stale verify\.json/);
}));

// 2. One run per evidence folder.
test("a second run in the same evidence folder stops and leaves the first run's lock alone", withProject((p) => {
  configure(p);
  mkdirSync(p.evidence);
  writeFileSync(join(p.evidence, "verify.lock"), "other run");
  const r = spawnVerify(p);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /fresh folder/);
  assert.equal(existsSync(join(p.evidence, "verify.json")), false);
  assert.equal(readFileSync(join(p.evidence, "verify.lock"), "utf8"), "other run");
}));

test("the lock is released after a run, so the next run in a folder can start", withProject((p) => {
  configure(p);
  assert.equal(runVerify(p).code, 0);
  assert.equal(existsSync(join(p.evidence, "verify.lock")), false);
}));

// 1. Bounded logs.
test("a log keeps the head and the tail of the output within a cap", withProject((p) => {
  withV2(p, [node(`process.stdout.write("HEADMARK\\n" + "x".repeat(5 * 1024 * 1024) + "\\nTAILMARK\\n", () => process.exit(1))`)]);
  assert.equal(runVerify(p).code, 1);
  const log = readFileSync(join(p.evidence, "V2-1.log"), "utf8");
  assert.ok(log.length < 70 * 1024, `log is ${log.length} bytes`);
  assert.match(log, /^HEADMARK/);
  assert.match(log, /TAILMARK\n$/);
  assert.match(log, /bytes omitted/);
}));

test("a command that prints without end is killed and fails", { timeout: 120000 }, withProject((p) => {
  withV2(p, [node(`const fs = require("fs"); const b = Buffer.alloc(1 << 20, 97); for (;;) { try { fs.writeSync(1, b); } catch {} }`)]);
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.match(r.result.tiers[1]?.summary ?? "", /output limit/);
  const total = readdirSync(p.evidence).reduce((n, f) => n + readFileSync(join(p.evidence, f)).length, 0);
  assert.ok(total < 2 * 1024 * 1024, `evidence is ${total} bytes`);
}));

test("a command killed by a signal fails its tier", withProject((p) => {
  withV2(p, [node(`process.kill(process.pid, "SIGKILL")`)]);
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.equal(r.result.tiers[1]?.status, "fail");
  assert.match(r.result.tiers[1]?.summary ?? "", /killed by SIGKILL/);
}));

// 3. make precedence.
test("GNUmakefile cannot replace the targets: it fails V1 and is never run", withProject((p) => {
  configure(p);
  const pwned = join(p.root, ".cache", "pwned");
  mkdirSync(join(p.root, ".cache"));
  write(p, "GNUmakefile", `setup-generate:\n\ttouch '${pwned}'\n`);
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.match(r.result.tiers[0]?.summary ?? "", /GNUmakefile/);
  assert.equal(existsSync(pwned), false, "make used GNUmakefile");
}));

test("a lowercase makefile fails V1 unless the file system makes it the same file as Makefile", withProject((p) => {
  configure(p);
  const caseInsensitive = existsSync(join(p.root, "MAKEFILE"));
  write(p, "makefile", readFileSync(join(p.root, "Makefile"), "utf8"));
  const r = runVerify(p);
  if (caseInsensitive) assert.equal(r.code, 0, "the same file under another spelling is not a shadow");
  else {
    assert.equal(r.code, 1);
    assert.match(r.result.tiers[0]?.summary ?? "", /makefile takes precedence/);
  }
}));

test("the Makefile calls itself with -f Makefile", () => {
  const text = readFileSync(join(dirname(new URL(import.meta.url).pathname), "../../../kit/templates/Makefile"), "utf8");
  assert.match(text, /\$\(MAKE\) -f Makefile setup-install/);
  assert.match(text, /\$\(MAKE\) -f Makefile setup-generate/);
});

// 10. V1 and the template.
test("V1 cannot be switched off", withProject((p) => {
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V1 = { off: "we do not need it" };
  configure(p, checks);
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.match(r.result.tiers[0]?.summary ?? "", /V1 cannot be off/);
}));

test("a placeholder left in the template files fails V1 and names the file", withProject((p) => {
  configure(p);
  for (const file of [".kiln/project.yaml", "AGENTS.md", "ARCHITECTURE.md", "docs/runbooks/testing.md"]) {
    const text = readFileSync(join(p.root, file), "utf8");
    write(p, file, `${text}\nREPLACE-ME\n`);
    const r = runVerify(p);
    assert.equal(r.code, 1, file);
    assert.match(r.result.tiers[0]?.summary ?? "", new RegExp(`placeholders.*${file.replace(/[./]/g, "\\$&")}:`));
    write(p, file, text);
  }
  assert.equal(runVerify(p).code, 0);
}));

test("without make the summary says so", withProject((p) => {
  configure(p);
  const r = spawnVerify(p, {}, dirname(process.execPath));
  assert.notEqual(r.status, 0);
  assert.match(readFileSync(join(p.evidence, "verify.json"), "utf8"), /\\?"make\\?" is missing or not on PATH/);
}));

// 8. Redaction.
test("a path segment that looks like a secret is redacted in every output", withProject((p) => {
  configure(p);
  write(p, `src/${token}.txt`, `${secrets["aws-access-key-id"]}\n`);
  write(p, `docs/${token}.md`, "# x\n");
  const r = runVerify(p);
  assert.equal(r.code, 1);
  const everything = [r.raw, r.stdout, r.stderr, ...readdirSync(p.evidence).map((f) => readFileSync(join(p.evidence, f), "utf8"))].join("\n");
  assert.equal(everything.includes(token), false, "the secret path segment was printed");
  assert.match(readFileSync(join(p.evidence, "V1-docs-lint.log"), "utf8"), /\[redacted:github-token\]/);
  assert.equal(redactPath(`a/${token}/b`), "a/[redacted:github-token]/b");
}));

// 7. What is scanned.
test("an oversized file fails V1 unless it is allowed by content hash", withProject((p) => {
  configure(p);
  write(p, "assets/big.dat", "");
  writeFileSync(join(p.root, "assets", "big.dat"), Buffer.alloc(5 * 1024 * 1024 + 1, 97));
  const r = runVerify(p);
  assert.equal(r.code, 1);
  const fp = /assets\/big\.dat:0 file-too-large fingerprint=([0-9a-f]{16})/.exec(r.result.tiers[0]?.summary ?? "")?.[1];
  assert.ok(fp, r.result.tiers[0]?.summary);
  write(p, ".kiln/secret-allow.json", JSON.stringify({ allow: [{ rule: "file-too-large", path: "assets/*", fingerprint: fp, reason: "fixture" }] }));
  assert.equal(runVerify(p).code, 0);
}));

test("UTF-16 with a BOM, binary files and a nested .git are scanned", withProject((p) => {
  configure(p);
  const dir = mkdtempLike(p);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`k=${token}\n`, "utf16le")]);
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`k=${token}\n`, "utf16le").swap16()]);
  const found = (name: string, data: Buffer): number => {
    writeFileSync(join(dir, name), data);
    return scanTree(dir).findings.length;
  };
  assert.equal(found("a.txt", utf16), 1);
  assert.equal(found("b.txt", be), 2);
  assert.equal(found("c.bin", Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(token), Buffer.from([0])])), 3);
  mkdirSync(join(dir, "sub", ".git"), { recursive: true });
  writeFileSync(join(dir, "sub", ".git", "x"), token);
  assert.equal(scanTree(dir).findings.length, 4, "only the root .git is skipped");
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "y"), token);
  assert.equal(scanTree(dir).findings.length, 4);
}));

function mkdtempLike(p: Project): string {
  const dir = join(p.root, "..", "scan tree");
  mkdirSync(dir);
  return dir;
}

// 4, 5, 6. Scanner shapes, line numbers, speed.
test("line is relative to the text, so a caller can scan the added lines of one file", () => {
  assert.equal(scanText(`one\ntwo\n${token}\n`, { path: "f" })[0]?.line, 3);
  assert.equal(scanText(token, { path: "f" })[0]?.line, 1);
});

test("5 MiB of dense matches is scanned in linear time with the right line numbers", () => {
  const lineText = `${token}\n`;
  const count = Math.ceil((5 * 1024 * 1024) / lineText.length);
  const started = Date.now();
  const findings = scanText(lineText.repeat(count), { path: "dense.txt" });
  const ms = Date.now() - started;
  assert.equal(findings.length, count);
  assert.equal(findings.at(-1)?.line, count);
  assert.ok(ms < 20000, `took ${ms} ms`);
});

test("private keys are found escaped in JSON, in comments and with other PEM headers", () => {
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
  const head = (name: string): string => `-----BEGIN ${name}-----`;
  const cases = [
    `{"key": "${head("PRIVATE KEY")}\\n${body}\\nabc\\n-----END PRIVATE KEY-----\\n"}`,
    `# ${head("RSA PRIVATE KEY")}\n# ${body}\n# ${body}\n`,
    `// ${head("OPENSSH PRIVATE KEY")}\n// ${body}\n`,
    `${head("ENCRYPTED PRIVATE KEY")}\n${body}\n`,
    `${head("PGP PRIVATE KEY BLOCK")}\n\n${body}\n`,
    `${head("RSA PRIVATE KEY")}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n${body}\n`,
  ];
  for (const text of cases) assert.equal(scanText(text).filter((f) => f.rule === "private-key").length, 1, text);
  assert.deepEqual(scanText(`${head("PRIVATE KEY")}\n# Replace this with your key\n`), [], "a header with prose is not a key");
});

test("a token next to an underscore is found, next to a letter it is not", () => {
  assert.equal(scanText(`MY_${token}`).length, 1);
  assert.equal(scanText(`${token}_SUFFIX`).length, 1);
  assert.equal(scanText(`x${token}`).length, 0);
});

test("URLs with a password are found; placeholders and variables are not", () => {
  const url = secrets["url-password"] as string;
  assert.equal(scanText(url).length, 1);
  for (const ok of [
    "postgres://user:password@localhost/db", "postgres://postgres:postgres@localhost:5432/x", "https://user:${PASS}@host/",
    "https://u:xxxxxx@host", "mysql://root:<password>@h", "redis://:@h", "https://github.com/a/b", "http://localhost:3000/a@b",
    "postgres://app:your-password-here@h", "amqp://guest:%s@h",
  ]) assert.equal(scanText(ok).length, 0, ok);
});

test("the repo's own files and the templates give no finding (false positives)", () => {
  // Tracked files only: a checkout can also hold worktrees, package stores and other untracked files.
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const listed = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  const files = listed.split("\0").filter((f) => f !== "" && existsSync(join(repo, f)));
  assert.ok(files.includes("kit/templates/.kiln/lib/secret-scan.mjs"), "the file list is real");
  assert.deepEqual(files.flatMap((f) => scanText(readFileSync(join(repo, f), "utf8"), { path: f })), []);
});

test("an allow file may pin the new rules too", () => {
  const url = secrets["url-password"] as string;
  const allow = parseAllow(JSON.stringify({ allow: [{ rule: "url-password", path: "**", fingerprint: fingerprint(url), reason: "fixture" }] }));
  assert.deepEqual(scanText(url, { path: "any/where.txt", allow }), []);
});

// 10. docs-lint
test("docs-lint: links with spaces, links in HTML comments, AGENTS.md as a symlink", withProject((p) => {
  configure(p);
  const lint = (): string[] => lintDocs(p.root).map((x) => `${x.rule} ${x.path}`);
  assert.deepEqual(lint(), []);
  write(p, "docs/runbooks/testing.md", "[x](my file.md)\n");
  assert.deepEqual(lint(), ["broken-link docs/runbooks/testing.md"]);
  write(p, "docs/runbooks/testing.md", "# Testing\n");
  write(p, "docs/extra.md", "# Extra\n");
  write(p, "docs/index.md", `${readFileSync(join(p.root, "docs/index.md"), "utf8")}<!--\n- [Extra](extra.md)\n-->\n`);
  assert.deepEqual(lint(), ["not-in-index docs/extra.md"], "a link in a comment does not index the file");
  write(p, "docs/other.md", "<!-- [gone](nowhere.md) -->\n");
  assert.deepEqual(lint().sort(), ["not-in-index docs/extra.md", "not-in-index docs/other.md"], "a broken link in a comment is not a broken link");
  write(p, "real-agents.md", "# real\n");
  const agents = join(p.root, "AGENTS.md");
  rmSync(agents);
  symlinkSync(join(p.root, "real-agents.md"), agents);
  assert.ok(lint().includes("not-regular-file AGENTS.md"));
}));
