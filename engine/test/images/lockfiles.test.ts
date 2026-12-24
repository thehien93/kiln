import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ImageBuildError } from "../../src/workspace/errors.ts";
import { hashDir } from "../../src/workspace/image.ts";
import { commandProblems, ignoredCopies, installScripts, rebuilds, dockerfiles, imageProblems, lockProblems } from "./lockfiles.ts";

const IMAGES = new URL("../../../kit/images/", import.meta.url).pathname;
const read = (p: string): string => readFileSync(join(IMAGES, p), "utf8");
const HASH = `sha512-${"A".repeat(86)}==`;
const lock = (pkgs: Record<string, object>): string => JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...pkgs } });
const good = { "node_modules/x": { version: "1.0.0", resolved: "https://registry.npmjs.org/x/-/x-1.0.0.tgz", integrity: HASH } };
const pkgJson = JSON.stringify({ dependencies: { x: "1.0.0" } });

// A copy of kit/images in a temp directory, with one more Dockerfile planted: the check must find it.
function plant(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kiln-images-"));
  cpSync(IMAGES, root, { recursive: true });
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}
const all = (root: string): string[] => dockerfiles(root).flatMap((d) => imageProblems(d).map((p) => `${d.slice(root.length)}: ${p}`));

test("every Dockerfile under kit/images installs npm packages only with `npm ci` from a lockfile that has a hash for every package (runner, verify and eval)", () => {
  const found = dockerfiles(IMAGES).map((d) => d.slice(IMAGES.length));
  assert.deepEqual(found, ["eval/Dockerfile", "runner/Dockerfile", "verify/Dockerfile"], "the check sees every image; a new image must be added here on purpose");
  assert.deepEqual(all(IMAGES), []);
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

test("a Dockerfile that installs an npm package without a lockfile fails the check (planted under kit/images)", () => {
  const forms = [
    "RUN npm install -g left-pad@1.3.0",
    "RUN npm i -g left-pad",
    "RUN apt-get update && npm install --no-fund left-pad",
    "RUN set -eu; \\\n    npm   install left-pad",
    "RUN npm add left-pad",
    "RUN npx left-pad",
    "RUN pnpm add -g left-pad",
    "RUN corepack prepare pnpm@10 --activate",
    "RUN yarn global add left-pad",
    'RUN sh -c "npm install left-pad"',
    "RUN env npm install left-pad",
    "RUN /usr/local/bin/npm install left-pad",
    "RUN npm ci --no-fund --no-audit --force",
    "RUN echo $(npm install left-pad)",
    "RUN ln -s /usr/local/bin/x /usr/local/bin/npm",
  ];
  for (const f of forms) {
    const root = plant({ "extra/Dockerfile": `FROM node:24\n${f}\n` });
    assert.ok(all(root).some((p) => p.startsWith("/extra/Dockerfile")), f);
  }
  assert.deepEqual(all(plant({ "extra/Dockerfile": "FROM node:24\nRUN echo hello && apt-get update\n" })), [], "a Dockerfile without npm is fine");
});

test("`npm ci` without the lockfile copied next to it, or run in another directory, or with the lockfile missing, fails", () => {
  const ci = "RUN set -eu; \\\n    cd /opt/kiln-npm; \\\n    npm ci --ignore-scripts --no-fund --no-audit\n";
  const copy = "COPY npm/package.json npm/package-lock.json /opt/kiln-npm/\n";
  assert.match(all(plant({ "a/Dockerfile": `FROM node:24\n${ci}` })).join("\n"), /npm ci without `COPY/);
  assert.match(all(plant({ "a/Dockerfile": `FROM node:24\n${copy}${ci.replace("/opt/kiln-npm;", "/tmp;")}` })).join("\n"), /does not run in \/opt\/kiln-npm/);
  assert.match(all(plant({ "a/Dockerfile": `FROM node:24\n${copy}${ci}` })).join("\n"), /package-lock\.json is missing/);
  assert.deepEqual(all(plant({ "a/Dockerfile": `FROM node:24\n${copy}${ci}`, "a/npm/package.json": pkgJson, "a/npm/package-lock.json": lock(good) })), []);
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

test("a planted image whose lockfile has an entry without a hash is found through the whole check", () => {
  const tampered = JSON.parse(lock(good)) as { packages: Record<string, Record<string, unknown>> };
  delete tampered.packages["node_modules/x"]!["integrity"];
  const root = plant({
    "a/Dockerfile": "FROM node:24\nCOPY npm/package.json npm/package-lock.json /opt/kiln-npm/\nRUN set -eu; \\\n    cd /opt/kiln-npm; \\\n    npm ci --ignore-scripts --no-fund --no-audit\n",
    "a/npm/package.json": pkgJson,
    "a/npm/package-lock.json": JSON.stringify(tampered),
  });
  assert.deepEqual(all(root), ["/a/Dockerfile: node_modules/x has no sha512 integrity hash"]);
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

test("commandProblems: comments and the `ln -s` of a tool into the lockfile install do not count", () => {
  assert.deepEqual(commandProblems("# npm install -g x\nRUN ln -s /opt/kiln-npm/node_modules/.bin/pnpm /usr/local/bin/pnpm\n"), []);
  assert.equal(commandProblems("RUN ln -s /opt/kiln-npm/node_modules/.bin/pnpm /usr/local/bin/pnpm && npm install x\n").length, 1);
});

test("the packages that run an install script are pinned for every image found by listing: claude-code in runner and eval, none in verify; each Dockerfile rebuilds exactly those by name", () => {
  const pinned: Record<string, string[]> = { "eval": ["@anthropic-ai/claude-code"], runner: ["@anthropic-ai/claude-code"], verify: [] };
  const found = dockerfiles(IMAGES).map((d) => d.slice(IMAGES.length).replace(/\/Dockerfile$/, ""));
  assert.deepEqual(found, Object.keys(pinned).sort(), "an image that is not pinned here fails: add it on purpose");
  for (const i of found) {
    assert.deepEqual(installScripts(read(`${i}/npm/package-lock.json`)), pinned[i], i);
    assert.deepEqual(rebuilds(read(`${i}/Dockerfile`)), pinned[i], i);
    assert.match(read(`${i}/Dockerfile`), /npm ci --ignore-scripts --no-fund --no-audit/, i);
  }
  assert.match(read("runner/PINNING.md"), /@anthropic-ai\/claude-code[\s\S]*postinstall/);
  assert.match(read("verify/PINNING.md"), /no install script/);
});

test("a new package with an install script, or one that is not rebuilt, fails the whole check", () => {
  const withScript = JSON.parse(lock(good)) as { packages: Record<string, Record<string, unknown>> };
  withScript.packages["node_modules/x"]!["hasInstallScript"] = true;
  const files = (df: string): Record<string, string> => ({ "a/Dockerfile": df, "a/npm/package.json": pkgJson, "a/npm/package-lock.json": JSON.stringify(withScript) });
  const head = "FROM node:24\nCOPY npm/package.json npm/package-lock.json /opt/kiln-npm/\nRUN set -eu; \\\n    cd /opt/kiln-npm; \\\n    npm ci --ignore-scripts --no-fund --no-audit";
  assert.match(all(plant(files(`${head}\n`))).join("\n"), /install script: \["x"\], rebuilt by name: \[\]/);
  assert.match(all(plant(files(`${head}; \\\n    npm rebuild @s/x --no-fund --no-audit\n`))).join("\n"), /\["x"\], rebuilt by name: \["@s\/x"\]/);
  assert.match(all(plant(files(`${head.replace(" --ignore-scripts", "")}\n`))).join("\n"), /npm ci without --ignore-scripts/);
  assert.match(all(plant(files(`${head.replace(" --ignore-scripts", "")}; \\\n    npm rebuild x2 --no-fund --no-audit\n`))).join("\n"), /not allowed|without --ignore-scripts/);
  assert.match(all(plant(files(`${head}; \\\n    npm rebuild --no-fund --no-audit\n`))).join("\n"), /not allowed/);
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
