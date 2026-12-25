import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { integrityOf, pnpmLock } from "./oops-fixtures.ts";
import { lockfileReview } from "./oops-lock.ts";

type ManifestOf = (importer: string) => Promise<unknown>;
/** Undefined when the lockfile change is allowed; else the reason. */
const lockfileProblem = async (before: Buffer, after: Buffer, manifestOf: ManifestOf): Promise<string | undefined> => (await lockfileReview(before, after, manifestOf)).problem;

/** The `package.json` that matches `pnpmLock`: the importer `.` declares `left` at the caret of its version. */
const manifestFor = (version = "1.0.1"): unknown => ({ name: "app", dependencies: { left: `^${version}` } });
const problem = async (after: string, before = pnpmLock("1.0.0"), manifest: unknown = manifestFor()): Promise<string | undefined> =>
  await lockfileProblem(Buffer.from(before), Buffer.from(after), async (imp) => (imp === "." ? manifest : undefined));
const I = integrityOf("1.0.1");
const refused = async (after: string, why: RegExp | undefined, label: string, before?: string, manifest?: unknown): Promise<void> => {
  const p = await problem(after, before, manifest);
  assert.notEqual(p, undefined, `${label}: must be refused`);
  if (why !== undefined) assert.match(p!, why, label);
};

describe("pnpm-lock.yaml: only a swap of registry packages is allowed", () => {
  test("a bump of the one package, in the registry form, is allowed", async () => {
    assert.equal(await problem(pnpmLock("1.0.1")), undefined);
  });

  test("the same text before and after is allowed (nothing changed is not this file's business)", async () => {
    assert.equal(await problem(pnpmLock("1.0.0"), pnpmLock("1.0.0"), manifestFor("1.0.0")), undefined);
  });

  // The five lines of the review, each in flow style, in block style and with quotes.
  const resolutions: Record<string, string[]> = {
    tarball: [
      " {tarball: https://evil.example/x.tgz}",
      ` {"tarball": "https://evil.example/x.tgz", "integrity": "${I}"}`,
      `\n      tarball: https://evil.example/x.tgz\n      integrity: ${I}`,
      `\n      'tarball': 'https://evil.example/x.tgz'\n      "integrity": "${I}"`,
      ` {integrity: ${I}, tarball: https://evil.example/x.tgz}`,
    ],
    git: [
      " {commit: abc, repo: 'https://evil.example/r.git', type: git}",
      `\n      type: git\n      repo: https://evil.example/r.git\n      commit: abc`,
      ` {"type": "git", "repo": "https://evil.example/r.git", "commit": "abc"}`,
      `\n      "type": 'git'\n      'repo': "https://evil.example/r.git"\n      commit: "abc"`,
    ],
    directory: [
      " {directory: ../evil, type: directory}",
      "\n      directory: ../evil\n      type: directory",
      ` {"directory": "../evil", "type": "directory"}`,
      `\n      'directory': "../evil"\n      "type": directory`,
    ],
    path: [` {integrity: ${I}, path: ../evil}`, `\n      integrity: ${I}\n      path: ../evil`],
  };
  for (const [name, variants] of Object.entries(resolutions)) {
    test(`a resolution with ${name} is refused in every style`, async () => {
      for (const res of variants) await refused(pnpmLock("1.0.1", { res }), /plain registry entry/, `${name}: ${res}`);
    });
  }

  const deps: string[] = [
    "\n    dependencies:\n      x: {file:../evil}",
    "\n    dependencies:\n      x:\n        file:../evil:",
    '\n    dependencies:\n      x: "file:../evil"',
    "\n    dependencies:\n      x: [link:../evil]",
    "\n    dependencies:\n      x: ['link:../evil']",
    "\n    dependencies:\n      x:\n        - link:../evil",
    "\n    dependencies:\n      x: link:../evil",
    "\n    dependencies:\n      x: file:../evil",
    "\n    dependencies:\n      x: https://evil.example/x.tgz",
    "\n    dependencies:\n      x: git+https://evil.example/r.git",
    "\n    dependencies:\n      x: github:a/b",
    "\n    dependencies:\n      x: workspace:*",
    "\n    optionalDependencies:\n      x: {file:../evil}",
    "\n    x: {file:../evil}",
    "\n    x: [link:../evil]",
  ];
  test("a snapshot whose dependencies or fields point to a file, a link, git or a URL is refused in every style", async () => {
    for (const snap of deps) await refused(pnpmLock("1.0.1", { snap }), /plain registry entry/, snap);
  });

  test("a registry dependency in a snapshot, with a peer suffix, is allowed; an alias to another package is refused", async () => {
    assert.equal(await problem(pnpmLock("1.0.1", { snap: "\n    dependencies:\n      right: 2.0.0(react@18.2.0)\n    transitivePeerDependencies:\n      - react" })), undefined);
    await refused(pnpmLock("1.0.1", { snap: "\n    dependencies:\n      alias: string-width@4.2.3" }), /plain registry entry/, "alias in a snapshot");
  });

  test("an entry that was there must not change: the same name and version with another integrity is refused", async () => {
    const m = manifestFor("1.0.0");
    await refused(pnpmLock("1.0.0", { res: ` {integrity: ${integrityOf("1.0.0", "X")}}` }), /was there and changed/, "integrity swap", undefined, m);
    await refused(pnpmLock("1.0.0", { snap: "\n    dependencies:\n      right: 2.0.0" }), /was there and changed/, "snapshot changed", undefined, m);
  });

  test("a package key that is not a registry name and version is refused", async () => {
    for (const key of ["left@https://evil.example/x.tgz", "left@file:../x", "left@link:../x", "left@^1.0.0", "left@latest", "left", "https://evil.example/x.tgz", "left@1.0.1 ", "left@1.0.1\\n"]) {
      const text = pnpmLock("1.0.1").replace("  left@1.0.1:\n    resolution", `  '${key}':\n    resolution`);
      await refused(text, /not a registry name and version/, key);
    }
  });

  test("a package entry with a field outside the list is refused (version, name, bin, scripts, anything new)", async () => {
    for (const f of ["version: 1.0.1", "name: evil", "bin: x", "hasInstallScript: true", "tarball: x", "peerDependencies: {x: 'file:../x'}", "engines: {node: 'link:x'}", "cpu: [x/y]"]) {
      await refused(pnpmLock("1.0.1").replace(`    resolution: {integrity: ${I}}`, `    resolution: {integrity: ${I}}\n    ${f}`), /plain registry entry/, f);
    }
  });

  test("an integrity that is not a sha digest is refused", async () => {
    for (const bad of ["abc", "md5-AAAA", "sha512-", `${I}\nx`, "https://x"]) await refused(pnpmLock("1.0.1", { res: ` {integrity: '${bad.replace(/\n/g, " ")}'}` }), /plain registry entry/, bad);
  });

  test("the importers: a version or specifier that is not a registry version, a new project, a new field or a new name is refused", async () => {
    const base = pnpmLock("1.0.1");
    await refused(base.replace("        version: 1.0.1", "        version: link:../evil"), /not a registry version/, "link version");
    await refused(base.replace("        version: 1.0.1", "        version: file:../evil"), /not a registry version/, "file version");
    await refused(base.replace("specifier: ^1.0.1", "specifier: file:../evil"), /not a registry version/, "file specifier", undefined, { dependencies: { left: "file:../evil" } });
    await refused(base.replace("specifier: ^1.0.1", "specifier: '*'"), /not a registry version/, "star specifier", undefined, { dependencies: { left: "*" } });
    await refused(base.replace("    dependencies:\n      left:", "    publishDirectory: ../x\n    dependencies:\n      left:"), /adds or removes a field/, "new field");
    await refused(base.replace("importers:\n", "importers:\n  sub:\n    dependencies: {}\n"), /adds or removes a project/, "new importer");
    await refused(base.replace("      left:\n", "      extra:\n        specifier: ^1.0.0\n        version: 1.0.0\n      left:\n"), /adds or removes a name/, "new name", undefined, { dependencies: { left: "^1.0.1", extra: "^1.0.0" } });
  });

  test("the importers and the package.json after the change say the same, and the version is the package and satisfies the specifier", async () => {
    const base = pnpmLock("1.0.1");
    await refused(base.replace("        version: 1.0.1", "        version: evil@1.0.0"), /not a registry version/, "alias version");
    await refused(base.replace("        version: 1.0.1", "        version: left@1.0.1"), /not a registry version/, "alias to itself");
    await refused(base.replace("        version: 1.0.1", "        version: 9.9.9"), /does not satisfy/, "version outside the specifier");
    await refused(base.replace("        version: 1.0.1", "        version: 2.0.0"), /does not satisfy/, "next major");
    await refused(base.replace("specifier: ^1.0.1", "specifier: ^1.0.1 || ^9.0.0"), /not a registry version/, "or-range", undefined, { dependencies: { left: "^1.0.1 || ^9.0.0" } });
    await refused(base, /differ in dependencies/, "specifier differs from the manifest", undefined, manifestFor("1.0.2"));
    await refused(base, /differ in dependencies/, "name missing in the manifest", undefined, { dependencies: {} });
    await refused(base, /differ in dependencies/, "name in another field of the manifest", undefined, { devDependencies: { left: "^1.0.1" } });
    await refused(base, /differ in dependencies/, "an extra name in the manifest", undefined, { dependencies: { left: "^1.0.1", more: "^1.0.0" } });
    await refused(base, /has no package.json/, "no manifest for the importer", undefined, null);
    await refused(base, /has no package.json/, "the manifest is not an object", undefined, []);
    assert.equal(await problem(base.replace("        version: 1.0.1", "        version: 1.0.1(react@18.2.0)")), undefined, "a peer suffix on the version is the same package");
    assert.equal(await problem(pnpmLock("1.0.5").replace("specifier: ^1.0.5", "specifier: ^1.0.1"), pnpmLock("1.0.0"), manifestFor("1.0.1")), undefined, "a wider specifier that is kept and a version inside it");
  });

  test("an importer of a sub project is paired with its own package.json; one that has none is refused", async () => {
    const two = (v: string): string => pnpmLock(v).replace("importers:\n", `importers:\n  apps/web:\n    dependencies:\n      right:\n        specifier: ^2.0.0\n        version: 2.0.0\n`);
    const ask = async (after: string, m: Record<string, unknown>): Promise<string | undefined> =>
      await lockfileProblem(Buffer.from(two("1.0.0")), Buffer.from(after), async (imp) => m[imp]);
    const good = { ".": manifestFor("1.0.1"), "apps/web": { dependencies: { right: "^2.0.0" } } };
    assert.equal(await ask(two("1.0.1"), good), undefined);
    assert.match((await ask(two("1.0.1"), { ".": good["."] }))!, /apps\/web.*no package.json/);
    assert.match((await ask(two("1.0.1"), { ...good, "apps/web": { dependencies: { right: "^2.1.0" } } }))!, /apps\/web.*differ/);
  });

  test("a big lockfile or too many new packages is refused by number", async () => {
    const many = (n: number, from = 0): string => Array.from({ length: n }, (_, i) => `  right${i + from}@2.0.0:\n    resolution: {integrity: ${integrityOf("2.0.0", String(i + from))}}\n`).join("");
    const lock = (n: number, from = 0): string => pnpmLock("1.0.0").replace("snapshots:", `${many(n, from)}snapshots:`);
    await refused(lock(30_001), /more than 30000/, "30001 entries", lock(0), manifestFor("1.0.0"));
    assert.equal(await problem(lock(2_000), lock(0), manifestFor("1.0.0")), undefined, "2000 new packages are the most");
    await refused(lock(2_001), /adds more than 2000/, "2001 new packages", lock(0), manifestFor("1.0.0"));
    const many2 = Array.from({ length: 1_001 }, (_, i) => `  p${i}:\n    dependencies: {}\n`).join("");
    await refused(pnpmLock("1.0.0").replace("importers:\n", `importers:\n${many2}`), /more than 1000 projects/, "1001 importers", pnpmLock("1.0.0").replace("importers:\n", `importers:\n${many2}`), manifestFor("1.0.0"));
  });

  test("the review lists the added and changed packages, bounded", async () => {
    const r = await lockfileReview(Buffer.from(pnpmLock("1.0.0")), Buffer.from(pnpmLock("1.0.1").replace("snapshots:", `  right@2.0.0:\n    resolution: {integrity: ${integrityOf("2.0.0")}}\nsnapshots:`)), async () => manifestFor("1.0.1"));
    assert.deepEqual(r, { packages: ["left@1.0.1", "right@2.0.0"] });
    const many = Array.from({ length: 150 }, (_, i) => `  r${i}@2.0.0:\n    resolution: {integrity: ${integrityOf("2.0.0", String(i))}}\n`).join("");
    const big = await lockfileReview(Buffer.from(pnpmLock("1.0.0")), Buffer.from(pnpmLock("1.0.0").replace("snapshots:", `${many}snapshots:`)), async () => manifestFor("1.0.0"));
    assert.equal(big.problem, undefined);
    assert.equal(big.packages?.length, 101);
    assert.equal(big.packages?.at(-1), "and 50 more");
  });

  test("a change of an importer to a version that was already in packages is listed too", async () => {
    const was = pnpmLock("1.0.0").replace("snapshots:", `  left@1.0.1:\n    resolution: {integrity: ${integrityOf("1.0.1")}}\nsnapshots:`);
    const now = was.replace("specifier: ^1.0.0\n        version: 1.0.0", "specifier: ^1.0.1\n        version: 1.0.1");
    assert.notEqual(now, was);
    assert.deepEqual(await lockfileReview(Buffer.from(was), Buffer.from(now), async () => manifestFor("1.0.1")), { packages: ["left@1.0.1"] });
  });

  test("a top-level field that is added, removed or changed is refused (settings, overrides, patches, checksums, version)", async () => {
    for (const [what, text] of [
      ["settings", pnpmLock("1.0.1").replace("autoInstallPeers: true", "autoInstallPeers: false")],
      ["lockfileVersion", pnpmLock("1.0.1").replace("'9.0'", "'6.0'")],
      ["overrides", pnpmLock("1.0.1", { extraTop: "overrides:\n  left: file:../evil\n" })],
      ["patchedDependencies", pnpmLock("1.0.1", { extraTop: "patchedDependencies:\n  left@1.0.1:\n    hash: x\n    path: patches/x.patch\n" })],
      ["pnpmfileChecksum", pnpmLock("1.0.1", { extraTop: "pnpmfileChecksum: sha256-x\n" })],
      ["packageExtensionsChecksum", pnpmLock("1.0.1", { extraTop: "packageExtensionsChecksum: sha256-x\n" })],
      ["unknown", pnpmLock("1.0.1", { extraTop: "evil: {file:../x}\n" })],
    ] as const) await refused(text, /top-level field|changes/, what);
    for (const [was, now] of [["overrides:\n  a: 1.0.0\n", "overrides:\n  a: 2.0.0\n"], ["patchedDependencies:\n  a:\n    hash: x\n", "patchedDependencies:\n  a:\n    hash: y\n"]]) {
      await refused(pnpmLock("1.0.1", { extraTop: now }), /changes/, "changed", pnpmLock("1.0.0", { extraTop: was }));
    }
  });

  test("a top-level field that is removed is refused, and so is a change in a field of an importer that is not a dependency map", async () => {
    await refused(pnpmLock("1.0.1"), /adds or removes a top-level field/, "removed", pnpmLock("1.0.0", { extraTop: "overrides:\n  a: 1.0.0\n" }));
    const withPublish = (dir: string): string => pnpmLock("1.0.1").replace("    dependencies:\n      left:", `    publishDirectory: ${dir}\n    dependencies:\n      left:`);
    await refused(withPublish("../evil"), /changes/, "importer field", withPublish("dist"));
  });

  test("YAML features that hide or reshape content are refused: anchors, aliases, tags, duplicate keys, several documents, merge keys", async () => {
    const ok = pnpmLock("1.0.1");
    await refused(ok.replace("excludeLinksFromLockfile: false", "excludeLinksFromLockfile: &a false"), /anchor/, "anchor");
    await refused(ok.replace("autoInstallPeers: true", "autoInstallPeers: &a true").replace("excludeLinksFromLockfile: false", "excludeLinksFromLockfile: *a"), /anchor|alias/, "alias");
    await refused(ok.replace("autoInstallPeers: true", "autoInstallPeers: !!bool true"), /tag/, "tag");
    await refused(ok.replace("settings:\n", "settings: &s\n"), /anchor/, "anchor on a map");
    await refused(ok.replace("settings:\n", "settings: !!map\n"), /tag/, "tag on a map");
    await refused(ok.replace("dependencies:\n      left:", "dependencies: !!map\n      left:"), /tag/, "tag on a nested map");
    await refused(ok.replace("settings:\n", "settings:\n  autoInstallPeers: false\n"), /duplicate/, "duplicate key");
    await refused(ok.replace("settings:\n", "settings:\n  ? [a, b]\n  : c\n"), /not a scalar/, "complex key");
    await refused(`${ok}---\nlockfileVersion: x\n`, /exactly one/, "two documents");
    await refused(ok.replace("settings:\n", "settings:\n  <<: {autoInstallPeers: false}\n"), /./, "merge key");
    await refused("", /not a mapping|exactly one/, "empty");
    await refused("- a\n- b\n", /not a mapping/, "a list");
    await refused("[", /cannot be parsed|error/, "broken");
    assert.match((await lockfileProblem(Buffer.from([0xff, 0xfe]), Buffer.from(ok), async () => manifestFor()))!, /UTF-8/);
  });

  test("a deeply nested document is a refusal, not a crash", async () => {
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    assert.match(await problem(`a: ${deep}\n`) ?? "", /./);
  });

  test("linear: a lockfile of many packages is judged in well under a second", async () => {
    const many = (n: number): string => `${pnpmLock("1.0.0")}${Array.from({ length: n }, (_, i) => `  right${i}@2.0.0:\n    resolution: {integrity: ${integrityOf("2.0.0", String(i))}}\n`).join("")}`;
    const t = Date.now();
    await refused(many(20_000).replace("  left@1.0.0:\n    resolution", "  left@1.0.0:\n    x: 1\n    resolution"), undefined, "big", many(20_000));
    assert.ok(Date.now() - t < 5_000, `took ${Date.now() - t} ms`);
  });
});
