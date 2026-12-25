import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { satisfies } from "./oops-range.ts";

const table: Array<[string, string, boolean]> = [
  ["1.2.3", "1.2.3", true], ["1.2.4", "1.2.3", false], ["1.2.3", "^1.2.3", true], ["1.9.0", "^1.2.3", true], ["2.0.0", "^1.2.3", false], ["1.2.2", "^1.2.3", false],
  ["0.2.5", "^0.2.3", true], ["0.3.0", "^0.2.3", false], ["0.2.2", "^0.2.3", false], ["0.0.3", "^0.0.3", true], ["0.0.4", "^0.0.3", false], ["0.1.0", "^0.0", false], ["0.0.9", "^0.0", true],
  ["0.9.9", "^0", true], ["1.0.0", "^0", false], ["1.2.9", "~1.2.3", true], ["1.3.0", "~1.2.3", false], ["1.2.2", "~1.2.3", false], ["1.9.9", "~1", true], ["2.0.0", "~1", false], ["1.2.7", "~1.2", true],
  ["1.5.0", "1", true], ["2.0.0", "1", false], ["1.2.9", "1.2", true], ["1.3.0", "1.2", false], ["9.9.9", "^1.0.1", false], ["1.0.1", "^1.0.1", true],
  // pre-releases: only a range that names one on the same x.y.z takes one
  ["1.2.3-beta.2", "^1.2.3-beta.1", true], ["1.2.3-beta.1", "^1.2.3-beta.2", false], ["1.2.3-beta.1", "^1.2.3", false], ["1.3.0-beta.1", "^1.2.3-beta.1", false],
  ["1.2.3", "^1.2.3-beta.1", true], ["1.2.3-beta.1", "1.2.3-beta.1", true], ["1.2.3-beta.2", "1.2.3-beta.1", false], ["1.2.3-1", "^1.2.3-alpha", false], ["1.2.3-alpha", "^1.2.3-1", true],
  ["1.2.3-rc", "^1.2.3-rc.1", false], ["1.2.3-rc.1", "^1.2.3-rc", true], ["1.0.0-x", "1-x", false], ["1.2.5-beta", "~1.2", false], ["1.5.0-beta", "^1.2.3", false], ["1.2.5-beta", "1.2", false],
  // forms that are not understood
  ["1.2.3", "*", false], ["1.2.3", "x", false], ["1.2.3", ">=1.0.0", false], ["1.2.3", "^1.0.0 || ^2.0.0", false], ["1.2.3", "latest", false], ["1.2.3", "workspace:*", false], ["1.2.3", "npm:evil@1.2.3", false],
  ["1.2.3", "^1.x", false], ["1.2.3", "", false], ["1.2.3", "^", false], ["1.2.3", "1.2.3 ", false], ["evil@1.2.3", "^1.0.0", false], ["1.2", "^1.0.0", false], ["1.2.3(react@18.0.0)", "^1.0.0", false],
  ["1.2.3+build", "^1.0.0", true], ["01.2.3", "^1.0.0", false], ["1.2.3-01", "^1.2.3-0", false],
];

describe("oops-range: the small own range check", () => {
  test("a table of versions against specifiers (0.x rules, ~, partial versions, pre-releases, forms that are refused)", () => {
    for (const [v, s, want] of table) assert.equal(satisfies(v, s), want, `${v} in ${s}`);
  });
});
