import assert from "node:assert/strict";
import { test } from "node:test";
import { GitError } from "./errors.ts";
import { taskBranch } from "./task-branch.ts";
import { assertRefName } from "./validate.ts";

const refused = (id: string): boolean => {
  try {
    taskBranch(id);
    return false;
  } catch (e) {
    assert.ok(e instanceof GitError && e.code === "INVALID_ARGUMENT", `${id}: ${String(e)}`);
    return true;
  }
};

test("the branch is kiln/<project>-<key>, and -vN from version 2", () => {
  assert.equal(taskBranch("app#142"), "kiln/app-142");
  assert.equal(taskBranch("wedding-invite#142"), "kiln/wedding-invite-142");
  assert.equal(taskBranch("app#142@v2"), "kiln/app-142-v2");
  assert.equal(taskBranch("app#142@v12"), "kiln/app-142-v12");
  assert.equal(taskBranch("app#a.b_c-d"), "kiln/app-a.b_c-d");
});

test("an id that does not match the task id pattern is a typed error", () => {
  for (const id of ["", "app", "app#", "#1", "App#1", "app#1@v", "app#1@2", "app#1 x", "app#1/../x", "app#1\n", "app#1@v2@v3", "app#a#b"]) assert.ok(refused(id), JSON.stringify(id));
  assert.ok(refused(undefined as unknown as string));
});

test("a key that ends in -v<number> is refused, so it cannot clash with a version suffix", () => {
  assert.ok(refused("app#142-v2"));
  assert.ok(refused("app#142-v2@v3"));
  assert.ok(refused("app#x-v10"));
  assert.ok(refused("app#142-V2"));
  assert.throws(() => taskBranch("app#142-V2"), /must not end in -v<number>/, "the lookalike rule fires before the case rule, whatever the case");
  assert.equal(taskBranch("app#142-v"), "kiln/app-142-v", "a key that only looks a little like it stays");
  assert.equal(taskBranch("app#142-v2x"), "kiln/app-142-v2x");
  assert.equal(taskBranch("app#v2"), "kiln/app-v2");
});

test("upper-case keys are refused: a file system that ignores case would make A-1 and a-1 one branch", () => {
  assert.ok(refused("app#A-1"));
  assert.ok(refused("app#a-B"));
  assert.ok(refused("app#SHIN-123"));
});

test("a version is @v2 or more, canonical: no @v0, @v1 or leading zero", () => {
  for (const id of ["app#1@v0", "app#1@v1", "app#1@v01", "app#1@v02", "app#1@v00"]) assert.ok(refused(id), id);
});

test("a name that assertRefName refuses is a typed error: trailing dot, .lock, .., a branch that is too long", () => {
  for (const id of ["app#1.", "app#1.lock", "app#a..b", `app#${"a".repeat(200)}`]) assert.ok(refused(id), id);
  assert.equal(taskBranch(`app#${"a".repeat(190)}`).length, "kiln/app-".length + 190);
});

// Every key up to length 4 over an alphabet that holds the troublesome pieces, with every kind of version: one project.
const ALPHABET = ["a", "b", "1", "-", "v", "2", ".", "A", "_"];
const VERSIONS = ["", "@v1", "@v2", "@v3", "@v10", "@v02", "@v0"];

test("property: in one project different ids give different branches (also on a file system that ignores case), or one is refused; every result is a valid ref", () => {
  const seen = new Map<string, string>();
  let accepted = 0;
  let total = 0;
  const keys: string[] = [];
  const build = (prefix: string, depth: number): void => {
    if (prefix !== "") keys.push(prefix);
    if (depth === 0) return;
    for (const c of ALPHABET) build(prefix + c, depth - 1);
  };
  build("", 4);
  for (const key of keys) {
    for (const v of VERSIONS) {
      const id = `app#${key}${v}`;
      total++;
      let branch: string;
      try {
        branch = taskBranch(id);
      } catch (e) {
        assert.ok(e instanceof GitError && e.code === "INVALID_ARGUMENT", id);
        continue;
      }
      accepted++;
      assert.equal(assertRefName(branch), branch, id);
      assert.ok(branch.startsWith("kiln/app-"));
      const folded = branch.toLowerCase();
      const other = seen.get(folded);
      assert.equal(other, undefined, `${id} and ${other} share a branch ${branch}`);
      seen.set(folded, id);
    }
  }
  assert.ok(accepted > 10_000 && accepted < total, `${accepted} of ${total}`);
});
