import assert from "node:assert/strict";
import { chmodSync, cpSync, rmSync, unlinkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ImageBuildError } from "../../src/workspace/errors.ts";
import { hashDir } from "../../src/workspace/image.ts";
import { IMAGE_HASHES } from "./image-hashes.ts";
import { KNOWN_IMAGES } from "./known-images.ts";
import { findImageFiles, hashProblems, ignoredCopies, installScripts, instructions, lockProblems, rebuilds, repoProblems, structureProblems, trackedEntries, trackedFiles } from "./lockfiles.ts";

const REPO = new URL("../../../", import.meta.url).pathname;
const IMAGES = join(REPO, "kit/images/");
const read = (p: string): string => readFileSync(join(IMAGES, p), "utf8");
const HASH = `sha512-${"A".repeat(86)}==`;
const lock = (pkgs: Record<string, object>): string => JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...pkgs } });
const good = { "node_modules/x": { version: "1.0.0", resolved: "https://registry.npmjs.org/x/-/x-1.0.0.tgz", integrity: HASH } };

// A copy of the image files of the repo in a temp directory, with files added or replaced: the check runs on it as on the repo.
function plant(files: Record<string, string> = {}): { root: string; tracked: string[] } {
  const root = mkdtempSync(join(tmpdir(), "kiln-images-"));
  cpSync(IMAGES, join(root, "kit/images"), { recursive: true });
  mkdirSync(join(root, "docs/spikes/container"), { recursive: true });
  cpSync(join(REPO, "docs/spikes/container/Dockerfile"), join(root, "docs/spikes/container/Dockerfile"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return { root, tracked: trackedFiles(root, true) };
}
const problemsOf = (files: Record<string, string> = {}): string[] => { const p = plant(files); return [...hashProblems(p.root, trackedEntries(p.root, true), IMAGE_HASHES), ...repoProblems(p.root, p.tracked, KNOWN_IMAGES)]; };
const rulesOf = (files: Record<string, string> = {}): string[] => problemsOf(files).filter((p) => !/\((read the diff|bytes changed)/.test(p) && !/bytes changed|new file under|mode \d|listed file is missing/.test(p));
const edit = (path: string, f: (t: string) => string): Record<string, string> => ({ [path]: f(readFileSync(join(REPO, path), "utf8")) });

test("the repo: every image file (any name with dockerfile or containerfile in any case, any file under kit/ that starts with FROM) is known; each has exactly its listed RUN lines, pinned FROMs and a locked npm tree", () => {
  const tracked = trackedFiles(REPO);
  assert.deepEqual(findImageFiles(REPO, tracked), Object.keys(KNOWN_IMAGES).sort());
  assert.deepEqual(repoProblems(REPO, tracked, KNOWN_IMAGES), []);
  assert.deepEqual(hashProblems(REPO, trackedEntries(REPO), IMAGE_HASHES), []);
});

test("the hash table: one changed byte in each kind of file (Dockerfile, lockfile, package.json, script, .dockerignore, notes, the spike file), a new file, a missing file, a symlink and a changed mode are red", () => {
  const kinds = ["kit/images/runner/Dockerfile", "kit/images/runner/npm/package-lock.json", "kit/images/runner/npm/package.json", "kit/images/verify/kiln-walk.mjs", "kit/images/runner/.dockerignore", "kit/images/runner/PINNING.md", "kit/images/runner/egress-proxy.ts", "docs/spikes/container/Dockerfile"];
  assert.deepEqual(problemsOf(), [], "the planted copy starts clean");
  for (const f of kinds) assert.ok(problemsOf(edit(f, (t) => `${t} `)).some((p) => p.startsWith(`${f}: bytes changed (read the diff`)), f);
  assert.ok(problemsOf({ "kit/images/runner/extra.txt": "x" }).some((p) => /new file under kit\/images/.test(p)));
  const gone = plant();
  unlinkSync(join(gone.root, "kit/images/runner/PINNING.md"));
  assert.ok(hashProblems(gone.root, trackedEntries(gone.root, true), IMAGE_HASHES).some((p) => /PINNING.md: listed file is missing/.test(p)));
  const link = plant();
  rmSync(join(link.root, "kit/images/runner/PINNING.md"));
  symlinkSync("Dockerfile", join(link.root, "kit/images/runner/PINNING.md"));
  assert.ok(hashProblems(link.root, trackedEntries(link.root, true), IMAGE_HASHES).some((p) => /PINNING.md: mode 120000/.test(p)));
  const mode = plant();
  chmodSync(join(mode.root, "kit/images/runner/PINNING.md"), 0o755);
  assert.ok(hashProblems(mode.root, trackedEntries(mode.root, true), IMAGE_HASHES).some((p) => /PINNING.md: mode 100755, listed 100644/.test(p)));
  assert.ok(Object.values(IMAGE_HASHES).every((v) => v.mode === "100644" || v.mode === "100755" ) && Object.keys(IMAGE_HASHES).length >= 20, "every file has a regular git mode");
});

test("Dockerfile instructions: only FROM, ARG, WORKDIR, USER, COPY, RUN, ENV, CMD and ENTRYPOINT; no blank or comment line inside a continuation", () => {
  const base = "kit/images/verify/Dockerfile";
  const plus = (line: string): string[] => rulesOf(edit(base, (t) => `${t}\n${line}\n`)).filter((p) => p.startsWith(base));
  for (const l of ["SHELL [\"/bin/sh\", \"-c\"]", "HEALTHCHECK CMD true", "LABEL a=b", "VOLUME /x", "EXPOSE 80", "STOPSIGNAL TERM"]) assert.ok(plus(l).some((p) => /instruction not allowed/.test(p)), l);
  assert.deepEqual(plus("ENV NODE_OPTIONS=--require=/x.js"), [], "ENV is allowed by the rules; the hash table holds its bytes");
  assert.ok(rulesOf(edit(base, (t) => t.replace("RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \\\n", "RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \\\n\n"))).some((p) => /blank or comment line inside a continued/.test(p)));
  assert.ok(rulesOf(edit(base, (t) => t.replace("RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \\\n", "RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \\\n # x\n"))).some((p) => /blank or comment line inside a continued/.test(p)));
});

test("the engine builds only directories under kit/images/: the image directory constants, and every call of ensureRunnerImage, name them", async () => {
  const { RUNNER_IMAGE_DIR } = await import("../../src/workspace/image.ts");
  const { VERIFY_IMAGE_DIR } = await import("../../src/verify/image.ts");
  const { EVAL_IMAGE_DIR } = await import("../../src/evaluate/image.ts");
  assert.deepEqual([RUNNER_IMAGE_DIR, VERIFY_IMAGE_DIR, EVAL_IMAGE_DIR], [join(REPO, "kit/images/runner/"), join(REPO, "kit/images/verify/"), join(REPO, "kit/images/eval/")]);
  const calls: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(join(REPO, d), { withFileTypes: true })) {
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (/\.ts$/.test(e.name) && !/\.test\.ts$|test-|fixture/.test(e.name)) {
        const text = readFileSync(join(REPO, p), "utf8");
        for (const m of text.matchAll(/ensureRunnerImage\(\{([^}]*)\}\)/g)) calls.push(`${p}: ${/dir: (\w+)/.exec(m[1] as string)?.[1] ?? "default"}`);
        for (const m of text.matchAll(/args\.push\(([^)]*)\)/g)) if (p === "engine/src/workspace/image.ts" && /dir\b/.test(m[1] as string)) calls.push(`${p}: build ${m[1]}`);
        if (p !== "engine/src/workspace/image.ts" && /["']build["']/.test(text) && /docker/i.test(text)) calls.push(`${p}: another docker build`);
      }
    }
  };
  walk("engine/src");
  assert.deepEqual(calls.sort(), ["engine/src/evaluate/image.ts: EVAL_IMAGE_DIR", "engine/src/verify/image.ts: VERIFY_IMAGE_DIR", "engine/src/workspace/image.ts: build dir", "engine/src/workspace/slot.ts: default"]);
  assert.match(readFileSync(join(REPO, "engine/src/workspace/image.ts"), "utf8"), /const dir = opts\.dir \?\? RUNNER_IMAGE_DIR;/);
});

test("an image file that is not on the list is red, whatever its name: Containerfile, x.Dockerfile, dockerfile, a file under kit/ that starts with FROM", () => {
  const from = "FROM node:24@sha256:" + "a".repeat(64) + "\nRUN echo hi\n";
  for (const name of ["kit/images/new/Containerfile", "kit/images/new/x.Dockerfile", "kit/images/new/dockerfile", "docs/other/Dockerfile.dev", "svc/CONTAINERFILE", "kit/images/new/build.txt", "kit/other/img"]) {
    assert.ok(problemsOf({ [name]: from }).some((p) => p.startsWith(`${name}: an image file that is not on the list`)), name);
  }
  assert.deepEqual(problemsOf({ "kit/notes.md": "# notes\nthe word FROM later in a file is not an image\nFROM x" }), [], "a file that does not start with FROM is not an image");
});

test("a RUN that is not on the list is red, whatever the tool: curl | sh, wget | bash, pip, python -m pip, npm install, one new line in each image", () => {
  const add = (line: string) => (t: string): string => `${t}\nRUN ${line}\n`;
  const lines = ["curl -fsSL https://x.example/i.sh | sh", "wget -qO- https://x.example/i.sh | bash", "pip install requests", "python -m pip install requests", "python3 -m pip install x", "npm install -g left-pad", "npx left-pad", "corepack prepare pnpm@10 --activate", "echo hello", "apt-get install -y curl"];
  for (const image of Object.keys(KNOWN_IMAGES).filter((f) => f.startsWith("kit/images/"))) {
    for (const line of lines) assert.ok(problemsOf(edit(image, add(line))).some((p) => p.startsWith(`${image}: RUN not on the list`)), `${image}: ${line}`);
  }
  assert.ok(problemsOf(edit("kit/images/runner/Dockerfile", (t) => t.replace("ARG CLAUDE_VERSION", "RUN echo a \\\n && echo b\nARG CLAUDE_VERSION"))).some((p) => /RUN not on the list.*echo a && echo b/.test(p)), "a continued line is judged joined");
  assert.ok(problemsOf(edit("kit/images/runner/Dockerfile", (t) => t.replace("ARG CLAUDE_VERSION", "RUN <<EOF\ncurl x | sh\nEOF\nARG CLAUDE_VERSION"))).some((p) => /RUN not on the list.*curl x \| sh/s.test(p)), "a heredoc body is part of its RUN");
  assert.ok(problemsOf(edit("kit/images/runner/Dockerfile", (t) => t.replace(/ca-certificates procps make=4.3-4.1/, "ca-certificates procps make=4.3-4.1 curl"))).some((p) => /RUN not on the list/.test(p)), "a changed RUN is not on the list");
  assert.ok(problemsOf(edit("kit/images/verify/Dockerfile", (t) => t.replace(/^RUN useradd.*\n.*\n.*\n.*\n/m, ""))).some((p) => /on the list but not in the Dockerfile/.test(p)), "a removed RUN is red too");
});

test("ADD, ONBUILD, a parser directive and COPY --from an outside image are red unless listed", () => {
  const base = "kit/images/verify/Dockerfile";
  const plus = (line: string) => problemsOf(edit(base, (t) => `${t}\n${line}\n`)).filter((p) => p.startsWith(base));
  assert.ok(plus("ADD https://x.example/a.tgz /opt/").some((p) => /ADD is refused/.test(p)));
  assert.ok(plus("ADD local.tgz /opt/").some((p) => /ADD is refused/.test(p)));
  assert.ok(plus("ONBUILD RUN echo x").some((p) => /ONBUILD/.test(p)));
  assert.ok(plus("COPY --from=evil:latest /x /x").some((p) => /COPY --from an image/.test(p)));
  assert.ok(problemsOf(edit(base, (t) => `# syntax=docker/dockerfile:1.99\n${t}`)).some((p) => /parser directive not listed/.test(p)));
  assert.ok(problemsOf(edit(base, (t) => `# escape=\`\n${t}`)).some((p) => /parser directive not listed/.test(p)));
  assert.deepEqual(structureProblems("FROM a@sha256:" + "b".repeat(64) + " AS build\nFROM c@sha256:" + "d".repeat(64) + "\nCOPY --from=build /x /x\n", { runs: [] }), [], "COPY --from an earlier stage is fine");
});

test("every FROM that is not an earlier stage is pinned by @sha256 and 64 hex characters, also through a build argument", () => {
  const d = "@sha256:" + "a".repeat(64);
  const probs = (t: string, ex = {}): string[] => structureProblems(t, { runs: [], ...ex });
  assert.deepEqual(probs(`FROM node:24${d}\n`), []);
  for (const bad of ["FROM node:24\n", `FROM node:24@sha256:${"a".repeat(63)}\n`, `FROM node:24@sha256:${"A".repeat(64)}\n`, "FROM node@sha1:abc\n", "FROM $IMG\n", `FROM node:24${d}\nFROM other\n`]) assert.ok(probs(bad).some((p) => /not pinned/.test(p)), bad);
  assert.deepEqual(probs(`ARG IMG=node:24${d}\nFROM $IMG\n`), [], "an argument whose default is pinned");
  assert.ok(probs("ARG IMG=node:24\nFROM ${IMG}\n").some((p) => /not pinned/.test(p)), "an argument whose default is not");
  for (const image of Object.keys(KNOWN_IMAGES).filter((f) => f.startsWith("kit/images/"))) {
    assert.ok(problemsOf(edit(image, (t) => t.replace(/^(FROM \S+?)@sha256:[0-9a-f]{64}/m, "$1"))).some((p) => /FROM is not pinned/.test(p)), `${image}: a removed digest is red`);
  }
});

test("the spike Dockerfile is a known file with an exception that says why, and nothing in engine/, kit/ or .github/ refers to it", () => {
  const spike = KNOWN_IMAGES["docs/spikes/container/Dockerfile"]!;
  assert.match(spike.exception ?? "", /record of an experiment.*never built by the engine or by CI/);
  const needle = ["spikes", "container"].join("/");
  const refs = trackedFiles(REPO).filter((p) => /^(engine|kit|\.github)\//.test(p) && !p.startsWith("engine/test/images/")).filter((p) => { try { return readFileSync(join(REPO, p), "utf8").includes(needle); } catch { return false; } });
  assert.deepEqual(refs, []);
  for (const f of Object.keys(KNOWN_IMAGES).filter((k) => k.startsWith("kit/"))) assert.equal(KNOWN_IMAGES[f]!.exception, undefined, `${f} has no exception`);
});

test("npm trees: install scripts are pinned per image, rebuilt by name, with the version check; a new script or a missing rebuild is red", () => {
  const pinned: Record<string, string[]> = { "kit/images/eval/Dockerfile": ["@anthropic-ai/claude-code"], "kit/images/runner/Dockerfile": ["@anthropic-ai/claude-code"], "kit/images/verify/Dockerfile": [] };
  for (const [f, scripts] of Object.entries(pinned)) {
    assert.deepEqual(KNOWN_IMAGES[f]!.scripts, scripts, f);
    assert.deepEqual(installScripts(readFileSync(join(REPO, f, "../npm/package-lock.json"), "utf8")), scripts, f);
    assert.deepEqual(rebuilds(readFileSync(join(REPO, f), "utf8")), scripts, f);
  }
  const lockPath = "kit/images/verify/npm/package-lock.json";
  const withScript = edit(lockPath, (t) => { const l = JSON.parse(t) as { packages: Record<string, Record<string, unknown>> }; l.packages["node_modules/pnpm"]!["hasInstallScript"] = true; return JSON.stringify(l); });
  assert.ok(problemsOf(withScript).some((p) => /lockfile packages with an install script/.test(p)), "a new install script");
  assert.ok(problemsOf(edit("kit/images/runner/Dockerfile", (t) => t.replace(/^( +npm ci) --ignore-scripts/m, "$1"))).some((p) => /without --ignore-scripts/.test(p)));
  assert.ok(problemsOf(edit("kit/images/runner/Dockerfile", (t) => t.replace(/claude --version/g, "claude -v"))).some((p) => /claude --version/.test(p) || /RUN not on the list/.test(p)));
  assert.ok(problemsOf(edit("kit/images/runner/Dockerfile", (t) => t.replace(/COPY npm\/package.json npm\/package-lock.json/, "COPY npm/package.json"))).some((p) => /npm ci without `COPY/.test(p)));
  assert.match(read("runner/PINNING.md"), /@anthropic-ai\/claude-code[\s\S]*postinstall/);
  assert.match(read("verify/PINNING.md"), /no install script/);
});

test("a lockfile of a real image with an entry without a hash fails the whole check (a changed hash value is caught by npm ci at build time, not here)", () => {
  const f = "kit/images/runner/npm/package-lock.json";
  const stripped = edit(f, (t) => { const l = JSON.parse(t) as { packages: Record<string, Record<string, unknown>> }; delete l.packages["node_modules/pnpm"]!["integrity"]; return JSON.stringify(l); });
  assert.ok(problemsOf(stripped).some((p) => /node_modules\/pnpm has no sha512/.test(p)));
  const http = edit(f, (t) => t.replace(/https:\/\/registry\.npmjs\.org\/pnpm/, "http://registry.npmjs.org/pnpm"));
  assert.ok(problemsOf(http).some((p) => /pnpm does not come from the registry/.test(p)));
});

test("instructions() normalises: continuation lines, comments inside a continued instruction, heredocs", () => {
  assert.deepEqual(instructions("RUN a \\\n  # note\n  && b\nFROM x\n"), ["RUN a && b", "FROM x"]);
  assert.deepEqual(instructions("RUN <<EOF\nx\ny\nEOF\nUSER u\n"), ["RUN <<EOF\nx\ny\nEOF", "USER u"]);
});

test("runner and verify install the same tools in the same versions as before (no new package)", () => {
  const deps = (p: string): Record<string, string> => (JSON.parse(read(p)) as { dependencies: Record<string, string> }).dependencies;
  assert.deepEqual(deps("runner/npm/package.json"), { "@anthropic-ai/claude-code": "2.1.335", "@openai/codex": "0.173.0", pnpm: "10.30.0" });
  assert.deepEqual(deps("verify/npm/package.json"), { pnpm: "10.30.0" });
  assert.match(read("runner/Dockerfile"), /^ARG CLAUDE_VERSION=2\.1\.335$/m, "the ARG that the eval test compares still equals package.json");
});

test("every package of every lockfile is one the lockfile names by a direct dependency or one of its dependencies: the two native-binary families are the only extras", () => {
  const names = (p: string): string[] => Object.keys((JSON.parse(read(p)) as { packages: Record<string, unknown> }).packages).filter((k) => k !== "").map((k) => k.slice("node_modules/".length)).sort();
  assert.deepEqual(names("verify/npm/package-lock.json"), ["pnpm"]);
  assert.deepEqual(names("runner/npm/package-lock.json").filter((n) => !/^@anthropic-ai\/claude-code-|^@openai\/codex-/.test(n)), ["@anthropic-ai/claude-code", "@openai/codex", "pnpm"]);
});

test("a lockfile entry without a hash fails, at the start, in the middle and at the end of the lockfile; so does a weak or malformed hash, a non-registry source and a link", () => {
  const entry = (n: string, over: object = {}): Record<string, object> => ({ [`node_modules/${n}`]: { version: "1.0.0", resolved: `https://registry.npmjs.org/${n}/-/${n}-1.0.0.tgz`, integrity: HASH, ...over } });
  const pkg = JSON.stringify({ dependencies: { a: "1.0.0" } });
  const bad: Array<[string, Record<string, object>, RegExp]> = [
    ["first", { ...entry("a", { integrity: undefined }), ...entry("b"), ...entry("c") }, /node_modules\/a has no sha512/],
    ["middle", { ...entry("a"), ...entry("b", { integrity: undefined }), ...entry("c") }, /node_modules\/b has no sha512/],
    ["last", { ...entry("a"), ...entry("b"), ...entry("c", { integrity: undefined }) }, /node_modules\/c has no sha512/],
    ["sha1", { ...entry("a", { integrity: "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=" }) }, /no sha512/],
    ["short sha512", { ...entry("a", { integrity: "sha512-AAAA" }) }, /no sha512/],
    ["empty", { ...entry("a", { integrity: "" }) }, /no sha512/],
    ["git source", { ...entry("a", { resolved: "git+https://github.com/x/y.git" }) }, /does not come from the registry/],
    ["other registry", { ...entry("a", { resolved: "https://evil.example/a.tgz" }) }, /does not come from the registry/],
    ["link", { ...entry("a", { link: true }) }, /does not come from the registry/],
  ];
  for (const [name, pkgs, re] of bad) assert.match(lockProblems(lock(pkgs), pkg).join("\n"), re, name);
  assert.deepEqual(lockProblems(lock({ ...entry("a"), ...entry("b"), ...entry("c") }), pkg), []);
  assert.match(lockProblems(JSON.stringify({ lockfileVersion: 2, packages: { "": {}, ...entry("a") } }), pkg).join(), /below 3/);
  assert.match(lockProblems(lock({}), pkg).join(), /no package/);
  assert.match(lockProblems(lock(entry("a")), JSON.stringify({ dependencies: { a: "^1.0.0" } })).join("\n"), /not an exact version/);
  assert.match(lockProblems(lock(entry("a")), JSON.stringify({ dependencies: { a: "1.0.1" } })).join("\n"), /not locked at 1\.0\.1/);
  assert.match(lockProblems(lock(entry("a")), JSON.stringify({ dependencies: { z: "1.0.0" } })).join("\n"), /z is not locked/);
});

test("what stays unpinned (apt packages) is listed next to each Dockerfile that installs one, and names each package of its apt-get line", () => {
  for (const image of ["runner", "verify"]) {
    const apt = /apt-get install[^\n]*?--no-install-recommends\s+([^&\\]+)/.exec(read(`${image}/Dockerfile`))?.[1]?.trim().split(/\s+/) ?? [];
    assert.ok(apt.length >= 3, image);
    const note = read(`${image}/PINNING.md`);
    for (const pkg of apt.map((p) => p.split("=")[0] as string)) assert.ok(note.includes(`\`${pkg}\``), `${image}: ${pkg} is listed`);
    assert.match(note, /not pinned/);
  }
});

test("a COPY source that the image's .dockerignore leaves out of the build context fails (the runner build failed with `/npm/package.json: not found`)", () => {
  const df = "FROM node:24\nCOPY npm/package.json npm/package-lock.json /opt/kiln-npm/\nCOPY egress-proxy.ts /opt/kiln/egress-proxy.ts\n";
  assert.deepEqual(ignoredCopies(df, "*\n!npm/package.json\n!npm/package-lock.json\n!egress-proxy.ts\n"), []);
  assert.deepEqual(ignoredCopies(df, "*\n!npm/package-lock.json\n!egress-proxy.ts\n"), ["COPY source npm/package.json is not allowed by .dockerignore"]);
  assert.deepEqual(ignoredCopies(df, "*\n!npm/package.json\n!npm/package-lock.json\n"), ["COPY source egress-proxy.ts is not allowed by .dockerignore"]);
  assert.deepEqual(ignoredCopies(df, undefined), [], "no .dockerignore: everything is in the context");
});

test("hashDir: no two different trees give the same input (file `a` = X NUL b NUL Y against `a` = X plus `b` = Y)", async () => {
  const mk = (files: Record<string, string>): string => {
    const d = mkdtempSync(join(tmpdir(), "kiln-hash-"));
    for (const [p, c] of Object.entries(files)) { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), c); }
    return d;
  };
  assert.notEqual(await hashDir(mk({ a: "X\0b\0Y" })), await hashDir(mk({ a: "X", b: "Y" })));
  assert.notEqual(await hashDir(mk({ "a/b": "Y" })), await hashDir(mk({ "a:b": "Y" })), "a path split is not a name");
});

test("hashDir: the executable bit and an empty directory are part of the hash; a symlink is refused with a clear error", async () => {
  const mk = (): string => { const d = mkdtempSync(join(tmpdir(), "kiln-hash-")); writeFileSync(join(d, "run"), "x"); return d; };
  const plain = mk();
  const exec = mk();
  chmodSync(join(exec, "run"), 0o755);
  assert.notEqual(await hashDir(plain), await hashDir(exec));
  const emptyDir = mk();
  mkdirSync(join(emptyDir, "e"));
  assert.notEqual(await hashDir(plain), await hashDir(emptyDir));
  const withLink = mk();
  symlinkSync("run", join(withLink, "l"));
  await assert.rejects(hashDir(withLink), (e: unknown) => e instanceof ImageBuildError && /a symlink: "l"/.test(e.message));
  const nested = mk();
  mkdirSync(join(nested, "d"));
  symlinkSync("../run", join(nested, "d", "l"));
  await assert.rejects(hashDir(nested), /a symlink: "d\/l"/);
});

test("hashDir covers files in subdirectories (the lockfile of an image is in npm/): a changed lockfile gives a new tag; a flat directory has a pinned value", async () => {
  const d = mkdtempSync(join(tmpdir(), "kiln-hash-"));
  writeFileSync(join(d, "a"), "1");
  const flat = await hashDir(d);
  assert.equal(flat, "6d7b10ccaf7b", "pinned: length-prefixed type, path, executable bit, content; this value changed once, so the images are rebuilt once");
  mkdirSync(join(d, "npm"));
  writeFileSync(join(d, "npm", "package-lock.json"), "x");
  const one = await hashDir(d);
  writeFileSync(join(d, "npm", "package-lock.json"), "y");
  const two = await hashDir(d);
  assert.notEqual(one, flat);
  assert.notEqual(one, two);
});

test("hashDir works on every real image directory under kit/images, found by listing (it threw EISDIR on eval)", async () => {
  const dirs = readdirSync(IMAGES, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.ok(dirs.length >= 3 && ["eval", "runner", "verify"].every((n) => dirs.includes(n)), dirs.join());
  const seen = new Set<string>();
  for (const n of dirs) {
    const h = await hashDir(join(IMAGES, n));
    assert.match(h, /^[0-9a-f]{12}$/, n);
    assert.ok(!seen.has(h), `${n} has its own hash`);
    seen.add(h);
  }
});
