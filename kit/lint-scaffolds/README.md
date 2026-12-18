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
The check is a gate and it fails closed. It reads text, it does not parse code, so it reports more than a parser would and refuses what it cannot read.
- Scripts: `.js .jsx .mjs .cjs .ts .tsx .mts .cts` and `.php`. A file that a rule's `from` matches and that is neither a script nor an inert type (`md txt json yaml css scss svg png ... lock snap csv pdf`) is **unchecked** and fails V2: add it to `exclude` when it cannot import code. So is a symlink or special file under `from`, and a file over 2 MiB.
- Accepted loader forms: `import ... from "x"` (any layout, comments allowed in it, import attributes), `export ... from "x"`, `import "x"`, `import("x")` and `require("x")` with one static string or backtick literal without `${}`, and TS `import a = require("x")`. Specifiers are decoded (`\u`, `\x`, line continuation) and lose `?query` and `#hash`. A backslash counts as a slash.
- Every other use of `require`, `createRequire`, `import(`, `import.meta.resolve`, `eval`, `new Function`, `Function(`, `Reflect.apply`, `_load` or `mainModule` makes the file **unchecked**, wherever the token is, also in a comment or a string: reword the comment. No binding is followed.
- A specifier is also reported when it is found only in a comment or in the raw text next to a regex literal the scanner misreads (the check takes the union of the raw and the comment-free text). A commented-out import therefore counts: remove it.
- A relative specifier is resolved against the importing file, and `forbid` is matched against the result with and without its extension and with `/index`. Any other specifier (a package, a path alias like `@/infra/db`, a PHP namespace) is matched as written, so write `forbid` the way the code spells it: `pg`, `@/infra/**`, `App\Infrastructure\*` (two backslashes each in JSON). Aliases are not resolved through `tsconfig`.
- PHP: `use A\B;`, `use function`, `use const`, comma lists, `use A\{B, C as D};`, `use` after other code on the line, every fully qualified name `\A\B\C` in the file, and `require`/`include` of one static string. `function () use ($x)` is accepted. Any other `use`, `require` or `include` makes the file unchecked.

## Limits
- Not seen: a module name built by a string the scan cannot read (`globalThis["req" + "uire"]`), generated code, an import in a template literal nested in `${}`. Do not treat it as a proof of the architecture; it is a ratchet against the common mistake.
- With `.kiln/arch-rules.json` present, V2 passes on the rules alone when `V2.commands` is empty. Without the file, V2 needs commands (or `{"off": "reason"}`) as before. Commands run after the rules and V2 stops at the first failure.
- A violation is in `$KILN_EVIDENCE_DIR/V2-arch-rules.log` and in the V2 summary.
