import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const report = readFileSync(`${root}docs/acceptance/week-1.md`, "utf8");
const rows = report.split("\n").filter((l) => /^\| \d+[a-z]? \|/.test(l)).map((l) => l.split("|").map((c) => c.trim()));
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A real title: `test("name`, `it("name`, `describe("name` in code (a comment does not count), or a markdown heading. */
function hasTitle(text: string, file: string, name: string): boolean {
  const re = file.endsWith(".md") ? new RegExp(`^#+\\s+${esc(name)}`, "m") : new RegExp(`^\\s*(?:test|it|describe)\\s*\\(\\s*["'\`]${esc(name)}`, "m");
  return re.test(text);
}
const STATUS = ["met", "not met", "needs a person"];

test("every exit criterion row has a status, and a met row names tests that exist", () => {
  assert.ok(rows.length >= 20, `only ${rows.length} rows`);
  for (const [, id, , status, evidence] of rows) {
    assert.ok(STATUS.includes(status!), `row ${id}: status ${status}`);
    assert.ok(evidence !== undefined && evidence.length > 20, `row ${id}: no evidence or reason`);
    if (status !== "met") continue;
    const pairs = [...evidence.matchAll(/`([^`]+\.(?:ts|md))`\s+"([^"]+)"/g)];
    assert.ok(pairs.length > 0, `row ${id}: a met row names at least one \`file\` "test name"`);
    for (const [, file, name] of pairs) {
      assert.ok(existsSync(`${root}${file}`), `row ${id}: ${file} does not exist`);
      assert.ok(hasTitle(readFileSync(`${root}${file}`, "utf8"), file!, name!), `row ${id}: ${file} has no test( / it( / describe( title or heading starting "${name}"`);
    }
  }
});

test("the counts in the report are the counts of its rows", () => {
  const n = (s: string): number => rows.filter((r) => r[3] === s).length;
  assert.ok(report.includes(`Counts: ${rows.length} rows, **${n("met")} met, ${n("not met")} not met, ${n("needs a person")} needs a person**`));
});

test("every week-1 exit criterion of the spec is in the report", () => {
  const spec = readFileSync(`${root}docs/specs/2026-11-30-kiln-design.md`, "utf8");
  const week1 = spec.slice(spec.indexOf("### Tuần 1"), spec.indexOf("### Tuần 2"));
  const exit = week1.slice(week1.indexOf("**Tiêu chí thoát:**"));
  for (const phrase of ["≥ 5/10", "handoff hợp lệ", "agent timeout", "index.lock", "healthcheck", ".codex/config.toml", "git push", "I1, I2, I6, I7, I8", "Spike tuần 1", "startup ritual", "allowlist của slot", "checkpoint thành công", ".github/workflows", "--dangerously"]) {
    assert.ok(exit.includes(phrase), `spec no longer says ${phrase}: update the report`);
  }
});
