import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { extractLinks, lintDocs } from "../../../kit/templates/.kiln/lib/docs-lint.mjs";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kiln docs "));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

const clean = {
  "AGENTS.md": "# Agents\n\nSee [docs](docs/index.md).\n",
  "docs/index.md": "# Index\n\n- [Testing](runbooks/testing.md)\n",
  "docs/runbooks/testing.md": "# Testing\n\nBack to [the index](../index.md#top).\n",
};

function problems(files: Record<string, string>): string[] {
  const root = project(files);
  try {
    return lintDocs(root).map((p) => `${p.rule} ${p.path}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("clean docs give no problem", () => {
  assert.deepEqual(problems(clean), []);
});

test("a broken relative link is found, an existing one and external ones are not", () => {
  const files = {
    ...clean,
    "docs/runbooks/testing.md": [
      "[ok](../index.md) [gone](missing.md) [web](https://example.com/x) [mail](mailto:a@b.c) [anchor](#top)",
      "[spaced](my%20file.md) <!-- url-encoded target that does not exist -->",
    ].join("\n"),
  };
  assert.deepEqual(problems(files), ["broken-link docs/runbooks/testing.md", "broken-link docs/runbooks/testing.md"]);
});

test("links inside code are ignored, reference definitions are checked", () => {
  const files = {
    ...clean,
    "docs/runbooks/testing.md": "`[x](nope.md)`\n\n```\n[y](nope2.md)\n```\n\n[ref]: ../nope3.md\n",
  };
  assert.deepEqual(problems(files), ["broken-link docs/runbooks/testing.md"]);
});

test("a file in docs/ that the index does not link is found", () => {
  assert.deepEqual(problems({ ...clean, "docs/domain/billing.md": "# Billing\n" }), ["not-in-index docs/domain/billing.md"]);
});

test("a missing index or AGENTS.md is reported", () => {
  const { "docs/index.md": _index, ...noIndex } = clean;
  assert.ok(problems(noIndex).includes("missing-file docs/index.md"));
  const { "AGENTS.md": _agents, ...noAgents } = clean;
  assert.ok(problems(noAgents).includes("missing-file AGENTS.md"));
});

test("AGENTS.md is limited to 100 lines", () => {
  const lines = (n: number): string => `${"line\n".repeat(n - 1)}[docs](docs/index.md)\n`;
  assert.deepEqual(problems({ ...clean, "AGENTS.md": lines(100) }), []);
  assert.deepEqual(problems({ ...clean, "AGENTS.md": lines(101) }), ["agents-too-long AGENTS.md"]);
});

test("extractLinks reads angle-bracket targets with spaces and titles", () => {
  assert.deepEqual(extractLinks('[a](<my file.md>) [b](x.md "title") ![i](img/p.png)'), ["my file.md", "x.md", "img/p.png"]);
});
