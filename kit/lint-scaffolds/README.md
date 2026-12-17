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
- Files: `.js .jsx .mjs .cjs .ts .tsx .mts .cts` (`import ... from`, `import "x"`, `export ... from`, `require("x")`, `import("x")` with a string literal) and `.php` (`use A\B\C;`).
- A relative specifier (`./x`, `../x`) is resolved against the importing file, and `forbid` is matched against the result with and without its extension and with `/index`.
- Any other specifier (a package, a path alias like `@/infra/db`, a PHP namespace) is matched as written, so write `forbid` the way the code spells it: `pg`, `@/infra/**`, `App\Infrastructure\*` (two backslashes each in JSON). Aliases are not resolved through `tsconfig`.

## Limits
- It reads text, it does not parse code. Comments are removed first, so a commented-out import is ignored and a quote inside a comment cannot hide an import. An import-looking text inside a string is still read (a false positive). Read: `import ... from` over any number of lines, `import "x"`, `export ... from`, `require`, `require?.`, `require.call/apply/bind`, `(0, require)`, `createRequire(...)("x")`, `Reflect.apply(require, ...)`, `import(...)`, `import.meta.resolve` with a string or backtick literal without `${}`.
- A file where a rule applies and that reads `require` into a value (`const r = require;`) cannot be checked and fails V2 as unchecked. A computed `import(name)`, a regex literal that looks like a string, and a template literal nested inside `${}` are not seen. Do not treat it as a proof of the architecture; it is a ratchet against the common mistake.
- A file over 2 MiB that a rule applies to fails V2 as unchecked.
- With `.kiln/arch-rules.json` present, V2 passes on the rules alone when `V2.commands` is empty. Without the file, V2 needs commands (or `{"off": "reason"}`) as before. Commands run after the rules and V2 stops at the first failure.
- A violation is in `$KILN_EVIDENCE_DIR/V2-arch-rules.log` and in the V2 summary.
