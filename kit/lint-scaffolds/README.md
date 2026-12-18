# Architecture rules for V2

V2 fails when a source file imports something it must not. The rules are a JSON file in the product repo, read by `.kiln/lib/arch-check.mjs`, which `scripts/verify` runs as part of V2. Node built-ins only: there is no package to install, and no git (verify runs on a `git archive` export).

Copy `arch-rules.ts.json` or `arch-rules.php.json` from this folder to `.kiln/arch-rules.json` and change the globs to your layout. `.kiln/**` is a guardrail path: the engine reads the file from the base branch, so an agent cannot loosen a rule in the branch it is verified on.

## Format
```json
{
  "version": 1,
  "exclude": ["src/generated/**"],
  "rules": [
    { "name": "domain-does-not-import-infra", "from": "src/domain/**", "forbid": "src/infra/**", "message": "optional text" }
  ]
}
```
- `from`: glob of the importing files, relative to the repo root.
- `forbid`: glob of what they must not import.
- `exclude`: extra globs to skip. `node_modules`, `vendor` and `.git` are always skipped.
- Globs: `**` any depth, `*` inside one path segment, `?` one character. `dir/**` also matches `dir` itself, so `import "../infra"` is caught.
- Every key is checked: an unknown key, a duplicate rule name or an empty `rules` list fails V2.

## What is matched
The check is a gate and it fails closed (L23, L28): it lists the forms that are allowed and treats everything else that touches a module loader as **unchecked**, which fails V2. It reads text with a linear tokenizer (`.kiln/lib/arch-tokens.mjs`, `arch-imports.mjs`, `arch-php.mjs`); no regular expression runs over a whole file, so the time grows with the size of the input and no input makes it blow up.
- Scripts: `.js .jsx .mjs .cjs .ts .tsx .mts .cts` and `.php`. A file that a rule's `from` matches and that is neither a script nor an inert type (`md txt json yaml css scss svg png ... lock snap csv pdf`) is unchecked: add it to `exclude` when it cannot import code. A file over 2 MiB is unchecked.
- Every symlink or special file anywhere in the tree outside `exclude` is unchecked, whatever its path (a link can bring a covered directory under another name). A rule whose `from` matches no file at all fails V2 as `(no-files)`: it checks nothing, so fix the glob or remove the rule.
- JS and TS, allowed: `import ... from "x"` (any layout, comments in it, import attributes), `export ... from "x"`, `import "x"`, `import("x")` and `require("x")` with one static string or backtick literal without `${}`, TS `import a = require("x")`, and `import.meta.url|dirname|filename|env`. Specifiers are decoded (`\u`, `\x`, line continuation) and lose `?query` and `#hash`; a backslash counts as a slash.
- Unchecked, wherever they are used: any other `require`, `createRequire`, `eval`, `importScripts`, `getBuiltinModule`, `_load`, `mainModule`, `dlopen`, `Function(` or `new Function`, `process.binding`, `module.constructor`, a dynamic `import(` that is not one static string, `import.meta.glob/resolve/...` or `import.meta` used as a value, a member named `import`, a computed access (`[...]`) on `globalThis`, `global`, `window`, `self`, `process`, `module`, `Reflect` or `exports`, a string that equals a loader name, an identifier written with an escape (`r\u0065quire`), and any text the tokenizer cannot lex (an unterminated string, comment or template, a backslash outside a string or regex, a PHP heredoc). A regex literal or JSX text that holds a quote can look like an unterminated string: the file is then unchecked; add it to `exclude` if it cannot import code. The word `require` in a comment is fine.
- A specifier inside a comment is reported too, so a commented-out import counts (an over-approximation: delete the line).
- A relative specifier is resolved against the importing file, and `forbid` is matched against the result with and without its extension and with `/index`. Any other specifier (a package, a path alias like `@/infra/db`, a PHP namespace) is matched as written, so write `forbid` the way the code spells it: `pg`, `@/infra/**`, `App\Infrastructure\*` (two backslashes each in JSON). Aliases are not resolved through `tsconfig`.
- PHP: `use A\B;`, `use function`, `use const`, comma lists, group `use A\{B, C as D,};`, `use` after other code on the line, trait `use` in a class and `function () use ($x)`. Every qualified name in code is reported as written, resolved against the current `namespace` (`namespace App; new Infrastructure\Db()` is `App\Infrastructure\Db`) and against `use` aliases; so is a qualified class name in a string or a comment. Static `require`/`include` of one string path is an edge. Any other `use`, `require`, `include`, `eval`, `create_function` and any heredoc make the file unchecked.

## Limits (what the scan does not see)
- A module name built by text the scan cannot read (anything not caught by the rules above), generated code, `/// <reference path>` comments, and a class chosen by a variable in PHP (`new $c`, `class_alias`, autoload callbacks).
- Transitive imports: a file that re-exports from an allowed module which itself imports a forbidden one is not followed. Add a rule on that module too.
- Paths that differ only in letter case are compared as written (`Src/Infra` is not `src/infra`).
- Do not treat it as a proof of the architecture; it is a ratchet against the common mistake.
- With `.kiln/arch-rules.json` present, V2 passes on the rules alone when `V2.commands` is empty. Without the file, V2 needs commands (or `{"off": "reason"}`) as before. Commands run after the rules and V2 stops at the first failure.
- A violation is in `$KILN_EVIDENCE_DIR/V2-arch-rules.log` and in the V2 summary.

## Diff check limits (`engine/src/gates/`)
The diff check reports facts; a fact only raises the tier for a person and never rejects a change by itself (that is W2-07's decision under spec 7.2). It matches the raw text of added lines, so it over-reports. It does not see: an assertion emptied or replaced by a trivial one, an early `return` before the checks, a condition that is true at run time (`skipIf(true)` is reported as a word, a computed condition is not evaluated), a test removed by editing a config file the tests are read from, and a skip that a word built by concatenation spells (`it["sk" + "ip"]` is reported as a computed member, other builders are not). A test file is one whose path has a test word (`test`, `spec`, `e2e`, `cypress`, `fixture`, `mock`, ...) as a whole path word, or whose text declares tests.
