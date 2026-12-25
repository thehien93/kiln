import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const REPORTS = ["week-1", "week-2"] as const;
type Report = { name: string; text: string; rows: string[][] };
const reports: Report[] = REPORTS.map((name) => {
  const text = readFileSync(`${root}docs/acceptance/${name}.md`, "utf8");
  return { name, text, rows: text.split("\n").filter((l) => /^\| \d+[a-z]? \|/.test(l)).map((l) => l.split("|").map((c) => c.trim())) };
});
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A real title: `test("name`, `it("name`, `describe("name` in code (a comment does not count), or a markdown heading. */
function hasTitle(text: string, file: string, name: string): boolean {
  const re = file.endsWith(".md") ? new RegExp(`^#+\\s+${esc(name)}`, "m") : new RegExp(`^\\s*(?:test|it|describe)\\s*\\(\\s*["'\`]${esc(name)}`, "m");
  return re.test(text);
}
const STATUS = ["met", "not met", "needs a person", "later stage"];

for (const { name, text: report, rows } of reports) {
test(`${name}: every exit criterion row has a status, and a met row names tests that exist`, () => {
  assert.ok(rows.length >= 20, `only ${rows.length} rows`);
  assert.equal(new Set(rows.map((r) => r[1])).size, rows.length, "row ids are unique");
  for (const [, id, , status, evidence] of rows) {
    assert.ok(STATUS.includes(status!), `row ${id}: status ${status}`);
    assert.ok(evidence !== undefined && evidence.length > 20, `row ${id}: no evidence or reason`);
    if (status !== "met") continue;
    const pairs = [...evidence.matchAll(/`([^`]+\.(?:ts|md))`\s+"([^"]+)"/g)];
    assert.ok(pairs.length > 0, `row ${id}: a met row names at least one \`file\` "test name"`);
    for (const [, file, name] of pairs) {
      assert.ok(existsSync(`${root}${file}`), `row ${id}: ${file} does not exist`);
      const body = readFileSync(`${root}${file}`, "utf8");
      assert.ok(hasTitle(body, file!, name!), `row ${id}: ${file} has no test( / it( / describe( title or heading starting "${name}"`);
      const line = body.split("\n").find((l) => l.includes(name!)) ?? "";
      assert.ok(!/\b(todo|skip)\b\s*:/.test(line), `row ${id}: "${name}" is marked todo or skip, so it proves nothing`);
    }
  }
});

test(`${name}: the counts in the report are the counts of its rows`, () => {
  const n = (s: string): number => rows.filter((r) => r[3] === s).length;
  const later = n("later stage") > 0 ? `, ${n("later stage")} later stage` : "";
  assert.ok(report.includes(`Counts: ${rows.length} rows, **${n("met")} met, ${n("not met")} not met, ${n("needs a person")} needs a person${later}**`));
});

}

test("every week-1 exit criterion of the spec is in the report", () => {
  const spec = readFileSync(`${root}docs/specs/2026-11-30-kiln-design.md`, "utf8");
  const week1 = spec.slice(spec.indexOf("### Tuần 1"), spec.indexOf("### Tuần 2"));
  const exit = week1.slice(week1.indexOf("**Tiêu chí thoát:**"));
  for (const phrase of ["≥ 5/10", "handoff hợp lệ", "agent timeout", "index.lock", "healthcheck", ".codex/config.toml", "git push", "I1, I2, I6, I7, I8", "Spike tuần 1", "startup ritual", "allowlist của slot", "checkpoint thành công", ".github/workflows", "--dangerously"]) {
    assert.ok(exit.includes(phrase), `spec no longer says ${phrase}: update the report`);
  }
});

test("every week-2 exit criterion of the spec is in the report", () => {
  const spec = readFileSync(`${root}docs/specs/2026-11-30-kiln-design.md`, "utf8");
  const week2 = spec.slice(spec.indexOf("### Tuần 2"), spec.indexOf("### Tuần 3"));
  const exit = week2.slice(week2.indexOf("**Tiêu chí thoát:**"));
  const wk = reports.find((x) => x.name === "week-2")!.text;
  const pairs: Array<[string, string]> = [["I10, I11", "I10"], ["≥ 4/5", "4 of 5"], ["≥ 50%", "50%"], ["BLOCKED", "BLOCKED"], ["I5", "I5"], ["apiKeyHelper", "apiKeyHelper"], ["Playwright MCP", "Playwright"], ["P10", "P10"], ["grader tree", "grader tree"]];
  for (const [inSpec, inReport] of pairs) {
    assert.ok(exit.includes(inSpec), `spec no longer says ${inSpec}: update the report`);
    assert.ok(wk.includes(inReport), `the week 2 report does not mention ${inReport}`);
  }
  for (const inv of ["I5", "I10", "I11"]) assert.ok(week2.includes(inv) || spec.includes(`| ${inv} |`), `spec has no ${inv}`);
});

// The list of rows is pinned by hand: removing a row, or adding one, is red until a person edits this list and the report together.
const WEEK_2_IDS = ["1a", "1b", "1c", "1d", "3", "3b", "4a", "4b", "4c", "4d", "5", "6", "7a", "7b", "8a", "8b", "8c", "9a", "9b",
  "2a", "2b", "2c", "2d", "2e", "2f", "2g", "2h", "2i", "2j", "2k", "2l", "2m", "2n", "2o", "2p", "2q", "2r", "2s", "2t", "2u", "2v", "2w", "2x", "2y", "2z", "10"];
test("week-2: the rows of the report are exactly the pinned list", () => {
  const wk = reports.find((x) => x.name === "week-2")!;
  assert.deepEqual(wk.rows.map((r) => r[1]).sort(), [...WEEK_2_IDS].sort());
});
