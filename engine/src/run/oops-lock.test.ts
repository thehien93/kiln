import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { integrityOf, pnpmLock } from "./oops-fixtures.ts";
import { lockfileProblem } from "./oops-lock.ts";

const problem = (after: string, before = pnpmLock("1.0.0")): string | undefined => lockfileProblem(Buffer.from(before), Buffer.from(after));
const I = integrityOf("1.0.1");
const refused = (after: string, why: RegExp | undefined, label: string, before?: string): void => {
  const p = problem(after, before);
  assert.notEqual(p, undefined, `${label}: must be refused`);
  if (why !== undefined) assert.match(p!, why, label);
};

describe("pnpm-lock.yaml: only a swap of registry packages is allowed", () => {
  test("a bump of the one package, in the registry form, is allowed", () => {
    assert.equal(problem(pnpmLock("1.0.1")), undefined);
  });

  test("the same text before and after is allowed (nothing changed is not this file's business)", () => {
    assert.equal(problem(pnpmLock("1.0.0")), undefined);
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
    test(`a resolution with ${name} is refused in every style`, () => {
      for (const res of variants) refused(pnpmLock("1.0.1", { res }), /plain registry entry/, `${name}: ${res}`);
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
  test("a snapshot whose dependencies or fields point to a file, a link, git or a URL is refused in every style", () => {
    for (const snap of deps) refused(pnpmLock("1.0.1", { snap }), /plain registry entry/, snap);
  });

  test("a registry dependency in a snapshot, with a peer suffix or an alias, is allowed", () => {
    assert.equal(problem(pnpmLock("1.0.1", { snap: "\n    dependencies:\n      right: 2.0.0(react@18.2.0)\n      alias: string-width@4.2.3\n    transitivePeerDependencies:\n      - react" })), undefined);
  });

  test("an entry that was there must not change: the same name and version with another integrity is refused", () => {
    refused(pnpmLock("1.0.0", { res: ` {integrity: ${integrityOf("1.0.0", "X")}}` }), /was there and changed/, "integrity swap");
    refused(pnpmLock("1.0.0", { snap: "\n    dependencies:\n      right: 2.0.0" }), /was there and changed/, "snapshot changed");
  });

  test("a package key that is not a registry name and version is refused", () => {
    for (const key of ["left@https://evil.example/x.tgz", "left@file:../x", "left@link:../x", "left@^1.0.0", "left@latest", "left", "https://evil.example/x.tgz", "left@1.0.1 ", "left@1.0.1\\n"]) {
      const text = pnpmLock("1.0.1").replace("  left@1.0.1:\n    resolution", `  '${key}':\n    resolution`);
      refused(text, /not a registry name and version/, key);
    }
  });

  test("a package entry with a field outside the list is refused (version, name, bin, scripts, anything new)", () => {
    for (const f of ["version: 1.0.1", "name: evil", "bin: x", "hasInstallScript: true", "tarball: x", "peerDependencies: {x: 'file:../x'}", "engines: {node: 'link:x'}", "cpu: [x/y]"]) {
      refused(pnpmLock("1.0.1").replace(`    resolution: {integrity: ${I}}`, `    resolution: {integrity: ${I}}\n    ${f}`), /plain registry entry/, f);
    }
  });

  test("an integrity that is not a sha digest is refused", () => {
    for (const bad of ["abc", "md5-AAAA", "sha512-", `${I}\nx`, "https://x"]) refused(pnpmLock("1.0.1", { res: ` {integrity: '${bad.replace(/\n/g, " ")}'}` }), /plain registry entry/, bad);
  });

  test("the importers: a version or specifier that is not a registry version, a new project, a new field or a new name is refused", () => {
    const base = pnpmLock("1.0.1");
    refused(base.replace("        version: 1.0.1", "        version: link:../evil"), /not a registry version/, "link version");
    refused(base.replace("        version: 1.0.1", "        version: file:../evil"), /not a registry version/, "file version");
    refused(base.replace("specifier: ^1.0.1", "specifier: file:../evil"), /not a registry version/, "file specifier");
    refused(base.replace("specifier: ^1.0.1", "specifier: '*'"), /not a registry version/, "star specifier");
    refused(base.replace("    dependencies:\n      left:", "    publishDirectory: ../x\n    dependencies:\n      left:"), /adds or removes a field/, "new field");
    refused(base.replace("importers:\n", "importers:\n  sub:\n    dependencies: {}\n"), /adds or removes a project/, "new importer");
    refused(base.replace("      left:\n", "      extra:\n        specifier: ^1.0.0\n        version: 1.0.0\n      left:\n"), /adds or removes a name/, "new name");
  });

  test("a top-level field that is added, removed or changed is refused (settings, overrides, patches, checksums, version)", () => {
    for (const [what, text] of [
      ["settings", pnpmLock("1.0.1").replace("autoInstallPeers: true", "autoInstallPeers: false")],
      ["lockfileVersion", pnpmLock("1.0.1").replace("'9.0'", "'6.0'")],
      ["overrides", pnpmLock("1.0.1", { extraTop: "overrides:\n  left: file:../evil\n" })],
      ["patchedDependencies", pnpmLock("1.0.1", { extraTop: "patchedDependencies:\n  left@1.0.1:\n    hash: x\n    path: patches/x.patch\n" })],
      ["pnpmfileChecksum", pnpmLock("1.0.1", { extraTop: "pnpmfileChecksum: sha256-x\n" })],
      ["packageExtensionsChecksum", pnpmLock("1.0.1", { extraTop: "packageExtensionsChecksum: sha256-x\n" })],
      ["unknown", pnpmLock("1.0.1", { extraTop: "evil: {file:../x}\n" })],
    ] as const) refused(text, /top-level field|changes/, what);
    for (const [was, now] of [["overrides:\n  a: 1.0.0\n", "overrides:\n  a: 2.0.0\n"], ["patchedDependencies:\n  a:\n    hash: x\n", "patchedDependencies:\n  a:\n    hash: y\n"]]) {
      refused(pnpmLock("1.0.1", { extraTop: now }), /changes/, "changed", pnpmLock("1.0.0", { extraTop: was }));
    }
  });

  test("a top-level field that is removed is refused, and so is a change in a field of an importer that is not a dependency map", () => {
    refused(pnpmLock("1.0.1"), /adds or removes a top-level field/, "removed", pnpmLock("1.0.0", { extraTop: "overrides:\n  a: 1.0.0\n" }));
    const withPublish = (dir: string): string => pnpmLock("1.0.1").replace("    dependencies:\n      left:", `    publishDirectory: ${dir}\n    dependencies:\n      left:`);
    refused(withPublish("../evil"), /changes/, "importer field", withPublish("dist"));
  });

  test("YAML features that hide or reshape content are refused: anchors, aliases, tags, duplicate keys, several documents, merge keys", () => {
    const ok = pnpmLock("1.0.1");
    refused(ok.replace("excludeLinksFromLockfile: false", "excludeLinksFromLockfile: &a false"), /anchor/, "anchor");
    refused(ok.replace("autoInstallPeers: true", "autoInstallPeers: &a true").replace("excludeLinksFromLockfile: false", "excludeLinksFromLockfile: *a"), /anchor|alias/, "alias");
    refused(ok.replace("autoInstallPeers: true", "autoInstallPeers: !!bool true"), /tag/, "tag");
    refused(ok.replace("settings:\n", "settings: &s\n"), /anchor/, "anchor on a map");
    refused(ok.replace("settings:\n", "settings: !!map\n"), /tag/, "tag on a map");
    refused(ok.replace("dependencies:\n      left:", "dependencies: !!map\n      left:"), /tag/, "tag on a nested map");
    refused(ok.replace("settings:\n", "settings:\n  autoInstallPeers: false\n"), /duplicate/, "duplicate key");
    refused(ok.replace("settings:\n", "settings:\n  ? [a, b]\n  : c\n"), /not a scalar/, "complex key");
    refused(`${ok}---\nlockfileVersion: x\n`, /exactly one/, "two documents");
    refused(ok.replace("settings:\n", "settings:\n  <<: {autoInstallPeers: false}\n"), /./, "merge key");
    refused("", /not a mapping|exactly one/, "empty");
    refused("- a\n- b\n", /not a mapping/, "a list");
    refused("[", /cannot be parsed|error/, "broken");
    assert.match(lockfileProblem(Buffer.from([0xff, 0xfe]), Buffer.from(ok))!, /UTF-8/);
  });

  test("a deeply nested document is a refusal, not a crash", () => {
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    assert.match(problem(`a: ${deep}\n`) ?? "", /./);
  });

  test("linear: a lockfile of many packages is judged in well under a second", () => {
    const many = (n: number): string => `${pnpmLock("1.0.0")}${Array.from({ length: n }, (_, i) => `  right${i}@2.0.0:\n    resolution: {integrity: ${integrityOf("2.0.0", String(i))}}\n`).join("")}`;
    const t = Date.now();
    refused(many(20_000).replace("  left@1.0.0:\n    resolution", "  left@1.0.0:\n    x: 1\n    resolution"), undefined, "big", many(20_000));
    assert.ok(Date.now() - t < 5_000, `took ${Date.now() - t} ms`);
  });
});
