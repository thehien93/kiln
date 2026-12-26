import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const REPORTS = ["week-1", "week-2", "week-3", "week-4"] as const;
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
  assert.ok(rows.length >= 18, `only ${rows.length} rows`);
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

const WEEK_3_IDS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18"];
const WEEK_4_IDS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24"];
test("week-3 and week-4: the rows of the reports are exactly the pinned lists, and the 'not met' and 'needs a person' rows name their issue", () => {
  const rows = (n: string) => reports.find((x) => x.name === n)!.rows;
  assert.deepEqual(rows("week-3").map((r) => r[1]).sort(), [...WEEK_3_IDS].sort());
  assert.deepEqual(rows("week-4").map((r) => r[1]).sort(), [...WEEK_4_IDS].sort());
  for (const n of ["week-3", "week-4"]) for (const r of rows(n)) if (r[3] === "not met" || r[3] === "needs a person") assert.match(r[4]!, /#\d+/, `${n} row ${r[1]}: ${r[3]} without an issue number`);
});

test("every week-3 and week-4 exit criterion of the spec is in its report", () => {
  const spec = readFileSync(`${root}docs/specs/2026-11-30-kiln-design.md`, "utf8");
  const section = (from: string, to: string): string => { const s = spec.slice(spec.indexOf(from), spec.indexOf(to)); return s.slice(s.indexOf("**Tiêu chí thoát:**")); };
  const week3 = section("### Tuần 3", "### Tuần 4");
  const week4 = section("### Tuần 4", "### Sau tuần 4");
  const wk3 = reports.find((x) => x.name === "week-3")!.text;
  const wk4 = reports.find((x) => x.name === "week-4")!.text;
  const pairs3: Array<[string, string]> = [["10 ticket", "10 tickets"], ["không PR trùng", "no duplicate PR"], ["không 2 worker", "no 2 workers"], ["I3, I4", "I3"], [".mcp.json", ".mcp.json"], ["output test không lọt vào commit", "test output"], ["không** làm task bị CANCELLED", "does not make the task CANCELLED"], ["`kiln doctor` báo lỗi", "kiln doctor"], ["giữa push và cập nhật SQLite", "between push and the SQLite update"], ["`max_runs` đúng cho mọi vai", "max_runs"], ["trước claim đầu", "before the first claim"]];
  const pairs4: Array<[string, string]> = [["24–48h", "24 to 48 hours"], ["metric đầu tiên", "first metric report"], ["PR v1 bị đóng, v2 được tạo", "v2 is made"], ["BLOCKED có PR mở", "BLOCKED with an open PR"], ["verdict sai schema", "off schema"], ["giữa VERIFYING", "VERIFYING"], ["`deps-unsatisfiable`", "deps-unsatisfiable"], ["ở MERGED không huỷ", "MERGED"], ["request changes", "request changes"]];
  for (const [inSpec, inReport] of pairs3) { assert.ok(week3.includes(inSpec), `spec no longer says ${inSpec}: update the report`); assert.ok(wk3.includes(inReport), `the week 3 report does not mention ${inReport}`); }
  for (const [inSpec, inReport] of pairs4) { assert.ok(week4.includes(inSpec), `spec no longer says ${inSpec}: update the report`); assert.ok(wk4.toLowerCase().includes(inReport.toLowerCase()), `the week 4 report does not mention ${inReport}`); }
});
