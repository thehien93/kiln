# Review lessons

Every finding a review raises becomes a rule here, so the next issue does not repeat it. **Following these rules is mandatory.**
- The implementer reads this file before writing code. The PR body has a "Lessons" table with one row for each lesson: `applies` with the test or line that satisfies it, or `n/a` with a one-line reason.
- The reviewer checks every `applies` row. A PR that breaks a lesson in this file is rejected, even when the lesson looks minor.
- Every review finding, blocking or minor, ends with a proposed new lesson (see `.claude/agents/kiln-reviewer.md`). The orchestrator adds it here before the next issue is dispatched.
- A lesson that can be checked by code becomes a test (for example `engine/test/ratchet/`), so it does not depend on someone remembering it.

Lessons are never deleted or loosened. A lesson that turns out wrong is marked `superseded by Lnn`, with the owner's approval.

## Guardrails (owner rule, absolute)
- **G1. Never loosen a guardrail.** `kit/guardrail-paths`, `.kiln/guardrail-paths` and `AGENT_INSTRUCTION_GLOBS` only gain globs, never lose or narrow one. `kit/manifest-fields` only loses fields, never gains one (a field there comes from the PR's head). Never raise a limit, add an allowlist entry, skip a check, or turn a policy error into infra or success. Never edit the spec. The list in `engine/test/ratchet/` only grows. A change that needs loosening stops and is reported to the owner.
- **G2. Never weaken a test.** Do not delete, skip, `.only`, `todo` or loosen an assertion to get green. Do not lower the test count of a file without saying why in the PR. A conditional skip is allowed only when a tool is genuinely absent, and it must give the reason (as `smoke.test.ts` does).
- **G3. Prove each test with a mutation.** For each acceptance criterion, the PR names the mutation that turns its test red. The reviewer repeats at least one mutation per criterion.

## From week 1 reviews
| # | Rule | From |
|---|---|---|
| L1 | Every multi-step write has a test for a crash between the steps. Sequence numbers come from the highest number claimed, never from a count. | #59 (PR #56) |
| L2 | A symlink, FIFO or unexpected file in a directory the engine reads is an explicit error, never skipped silently. | #59 |
| L3 | Every untrusted input has a size and count limit, and one kind of data cannot use up another's budget (for example invalid handoffs vs evidence). | #59 |
| L4 | Secret redaction covers encoded forms: bare token, base64, and a value that is a whole header. | #59 (PR #54) |
| L5 | No check-then-create: create atomically (exclusive create, `mkdir`, a unique name) and handle the "already exists" error. | #70 (PR #68) |
| L6 | A timeout or unknown answer from infrastructure (docker events, CLI, network) is an infra error. It is never read as "nothing happened" or as success. | #70 |
| L7 | A host I/O error (EIO, EROFS, ENOSPC on the host) is infra, never a content failure of the code being graded. | #70 |
| L8 | An identifier shared by several modules is validated by the strictest consumer's rule at the earliest point where it is read (project id vs slot id). | #76 |
| L9 | An image contains every tool that the templates and spec commands call. A docker test runs the real template command inside that image. | #76 |
| L10 | Tests wait on conditions, not on time or sample counts. Before merge, a timing-sensitive test passes 20 runs in a row while `pnpm test:docker` runs in parallel. | #78 |
| L11 | Errors are classified by an explicit list of codes, never by message text. Every new error code is listed as policy, config or infra, and a test fails when a code is unclassified. | #80, #82 |
| L12 | A terminal state is reached only when its observable effect is true (`done` needs a pushed head). Test the invariant itself, not only the happy path. | #80 |
| L13 | Do not leave unreachable branches. Remove them, or comment why they are defensive. | #82 |
| L14 | A check that bans a pattern scans whole-file text and is tested with the multi-line, aliased, computed and reformatted forms of the pattern, not only the one-line form. | PR #90 review |
| L15 | A check that bans a pattern is also tested on legitimate code that looks like it (a `todo:` data key, the pattern inside a string or comment), so it never fires there. | PR #90 review |
| L16 | A guardrail rule is worded the same way everywhere it appears (lessons, test comments, PR body), with the allowed direction of change stated for each list. | PR #90 review |
| L17 | A pinned "never deleted" list pins the content of each item, not only its id. | PR #90 review |
| L18 | The reviewer's guardrail diff paths list every guarded location of the repo; a test checks them against `.kiln/guardrail-paths`. | PR #90 review |
| L19 | A check that bans a call pattern does not depend on the argument count or on the name the function is bound to. Test it with fewer arguments, import and `const` aliases, shorthand and computed keys, optional chaining, parenthesised and destructured members. | PR #90 second review |
| L20 | A text scan that is not a parser lists what it cannot see, and the reviewer checks those by hand. For `engine/test/ratchet/weakened.ts`: whether a condition is true at run time, a test name or modifier built at run time (`test[name]`, `eval`), and test files with other extensions than `.test.{ts,mts,cts,js,mjs,cjs}`. | PR #90 second review |
| L21 | A check for a banned call also catches indirect forms (`.call`, `.apply`, `.bind`, `Reflect.apply`, reading the function into a value) and empty values that look valid (an empty reason string). | PR #90 third review |
| L22 | A ban on a call also bans every binding form of the same function: destructuring from the context or the module, a parameter pattern, a renamed binding, and a body defined apart from the test call. Each form gets a corpus line, and so does a reason made only of spaces. | PR #93 review |
| L23 | A check that keeps something out (a weakened test, implementer text in a brief) is an allow-list of the exact forms that may be present, plus line-by-line reviewed exceptions. It is never a deny-list of known bad forms, because each review finds the next variant. Test free text and new spellings placed before, between and after the allowed parts. | PR #93 and PR #88 reviews |
| L24 | Every rule of a check (each regex alternative, each limit, each value that forces a decision) has its own test that goes red when only that rule is removed. The PR lists the mutation for each rule, and the reviewer repeats them. | PR #88 review |
| L25 | When prose (a skill, the spec) says a finding forces a decision, the engine's loader enforces it for every severity. The engine never relies on a model following the text. | PR #88 review |
| L26 | A ban covers every syntax of every language it claims to support: option bags (`{ skip: true }`), conditional forms (`skipIf`, `runIf`), and calls without parentheses (Ruby `xit "x" do`). Keep one corpus row per form and per language. | PR #89 review |
| L27 | A scanner never hides text it cannot lex. A regex literal, nested template or unknown quote is treated as raw text, so the scan reports more and never less. | PR #89 review |
| L28 | A gate that cannot recognise a construct fails closed as "unchecked": a loader read into a value, a dynamic import, an import form it cannot parse, a file type its rules match but it cannot read. | PR #89 review |
| L29 | A parser covers the whole grammar it claims (PHP group and comma `use`, JS escape sequences in specifiers, query strings). Any syntax it does not support is a documented limit and a failing test fixture. | PR #89 review |
| L30 | A comment that names a guarantee ("kept equal by x.test.ts") points at a file or test that exists. | PR #89 review |
| L31 | A precondition check on infrastructure tells "does not exist or was never configured" (config) apart from "exists but stopped, crashed, or the check itself failed" (infra). Test both with a real stopped resource. | PR #91 review |
| L32 | A uniqueness check on derived values (ports, names) covers every value the module can derive: every name, slot and lane. Test it with a loop over all combinations, including bases 1 apart. | PR #91 review |
| L33 | After a crash between the steps of a create sequence (role, then database), a retry succeeds and cleanup leaves no orphan. A test injects the orphan after each step. | PR #91 review |
| L34 | When a file is both guarded and handled by a more specific rule (a manifest merged per field), the guardrail wins: the file comes whole from base. Decide the guard before the specific handler runs, and test a project glob that names such a file. | PR #92 review |
| L35 | A file kind that Kiln cannot split into safe and unsafe parts (a manifest without a field parser, a symlink where a manifest is expected) is taken whole from base. Splitting is the listed exception, never the default. | PR #92 review and #94 |
| L36 | A checked file that was parsed never passes on raw bytes from the head: write the output from the parsed, allowed fields. A duplicate key is an error, because two parsers can read it differently. | PR #92 review |
| L37 | Untrusted bytes are decoded strictly: invalid UTF-8 or an unexpected encoding is a classified error, never replacement characters that change what is compared. | PR #92 review |
| L38 | Every error a module can throw has a class (policy, config or infra) with a stable code, including errors from parsers, git and the file system. A test provokes each code; a bare `Error` that reaches the caller is a defect. | PR #92 review |
| L39 | A rule for a kind of file names every ecosystem Kiln claims to support, and has a test for each one. A rule tested only on `package.json` is not tested for Composer, Cargo, Go, Ruby or Python. | PR #92 review |
| L40 | An exception to a guard is keyed by one exact entry. It is never matched by basename, lower-casing or a pattern, because a look-alike then inherits the exception. | PR #92 review and #94 |
| L41 | Path matching is tested with Unicode names in both NFC and NFD, for the path and for the glob, and with case variants. If any form matches a guard, the path is guarded. | PR #92 review and #94 |
| L42 | A guardrail for a stack covers every kind of config that decides how checks run: test runner, lint, format, build, task runner and toolchain pin, with local and dot-file variants. Go through that list for each stack. | PR #95 review |
| L43 | A test that claims to cover every item of a list reads the list itself (the file or the constant) and fails when an item has no case. A hand-written subset does not count as "every". | PR #95 review |
| L44 | A scan for a banned word also rejects the spellings that hide it: an escape inside an identifier, a string whose decoded value is the word, and a call through a computed member. When a blind spot listed under L20 can be closed by code, close it. | PR #93 final review |
| L45 | A claim that a mutant is equivalent needs a recorded search for an input that tells it apart: wildcards and character classes, case, Unicode forms, empty and boundary values. The reviewer searches too, and any such input becomes a test. | PR #96 review |
| L46 | A scan does not guess which names hold the protected object (a test context, a module), because each callback shape or alias is one more miss. It bans the construct wherever it appears, with reviewed exceptions, after counting the real uses with a counter proven on planted cases. | PR #97 review |
| L47 | Do not hand-write a lexer or a parser for a language when an approved package already has one. For TypeScript and JavaScript in this repo, read the compiler's own syntax tree (`typescript/unstable/sync`, as `engine/test/ratchet/parse.ts` does). Where no parser can be used (kit scripts without dependencies, other languages), L27 to L29 apply and the lexer has its own corpus. | PR #97 second review |
| L48 | A rule that turns code into a literal is tested with a banned word placed in the span it would hide. Every window or length limit in a scan has a test just under it and just over it. | PR #97 second review |
| L49 | A check of git output is tested on real git output: quoted, non-ASCII and spaced paths, add, modify, delete, rename and binary, and every option the engine passes. Synthetic strings alone prove nothing about git. | PR #88 second review |
| L50 | The spec, the skill and the loader state one rule in the same words. A loader that refuses what the spec allows, or a skill that tells the agent something the loader refuses, is a spec/code mismatch: report it and settle it before merge. | PR #88 second review |
| L51 | Mutate inside every regular expression too: each bound, quantifier, prefix, anchor and alternative. Loosening `[0-7]{6}` to `.+` opens a free-text channel even when the rule as a whole has a test. | PR #88 second review |
| L52 | A gate that does not follow symlinks reports every symlink it meets, including one on a parent of a rule's directory. A rule whose pattern matches no file is reported, never passed silently. | PR #89 second review |
| L53 | Alternatives inside a repeated group of a regular expression never match the same character, and no work is repeated per match over the whole text. Prove it with a growth test between two input sizes, not with a wall-clock limit. | PR #89 second review |
| L54 | A ban over a language goes through that language's own frameworks: every receiver, annotation family and option. Each entry of a word list has its own corpus row, and a test that reads the list fails when a row is missing. | PR #89 second review |
| L55 | A check that counts test declarations in a diff also sees a test that was moved into a block comment, because the added line cancels the removed one. | PR #89 second review |
| L56 | A guarantee that rests on a lock names the lock's scope (one process, one slot, one machine) in the code and in the PR, and says who prevents the case outside that scope. | PR #91 second review |
| L57 | A test for a race or a lock holds one side with a latch until the other side is there. It never relies on a sleep or on timing, so its mutation turns red on every run. | PR #91 second review |
| L58 | A name given to a filter that takes a pattern (`docker ps --filter name=`, `grep`, a glob) is escaped, and the result is compared with the exact name. | PR #91 second review |
| L59 | Each rule has a corpus case that only this rule flags. When two rules flag the same case, removing one of them goes unnoticed, so green tests say nothing about it. | PR #97, own mutation run |
| L60 | A commit, a push or a merge depends on the exit status of the check itself. A pipe into `grep` or `tail` hides it: write the output to a file, test the status, then filter the file. Keep the whole log, so a rare failure can be explained later. | PR #97, own mistake, and PR #91 |
| L61 | A rule that protects an object covers every way to read a run-time name from it: element access, destructuring in declarations and in assignments, `Reflect`, `Object.*`, and code in strings (`eval`, `Function`, `vm`). A form that stays open is named as a limit by its form, not by the kind of object. | PR #97 final review |
| L62 | A ban on a name covers every way to reach that name: a property of `globalThis`, a string key, an alias, a destructured member and `.constructor`. Each way has a case, or is named as a limit by its form. | PR #100 review |
| L63 | A row of a mutation table describes exactly the edit that was run. The reviewer repeats a sample from the description, not from the author's script, so a row that says more than was tested is found. | PR #100 review |
| L64 | A Lessons table, a comment or a test name cites only lesson ids that exist in this file on `main`. A new lesson lands first; until then the PR states the rule in words. | PR #96 third review |
| L65 | A claim that a mutant of a regular expression is equivalent argues over every character class. `.` does not match `\r`, U+2028 or U+2029, so `$` after `.+` is not redundant. | PR #88 third review |
| L66 | A parser that can split an input in several ways resolves it by a stated rule or refuses it. It never takes the first candidate, and the ambiguous input is a test. | PR #88 third review |
| L67 | A decoded name that reaches a list, a log or a report is shown on one line and cannot look like another name: control characters, line separators and invalid UTF-8 stay escaped. A fence protects the block, not the list inside it. | PR #88 third review |
| L68 | Mutations run in a copy outside the worktree, so an interrupted run cannot leave a mutation in code that gets committed. Read the full diff before every commit. | PR #89, found after a stopped run |
| L69 | A hand-written lexer in a gate is tested against an oracle, the language's real parser, over generated programs and real sources: whatever the oracle sees is reported, or the file is unchecked. A hand-picked corpus does not find lexer gaps. | PR #89 third review |
| L70 | A scanner of source text treats a character it does not know as unreadable, never as part of a name. Whitespace and line terminators are an explicit list that includes U+2028, U+2029 and the Unicode spaces. | PR #89 third review |
| L71 | Where a scanner cannot decide between two readings, such as a slash after `)` or `}`, the file is unchecked unless both readings give the same result. It never guesses from the previous token. L79 is the case where both readings can be computed and combined. | PR #89 third review |
| L72 | A diff check for hidden code compares what is visible before and after the change. Removing a closer (`*/`, a triple quote, `=end`, `#endif`) hides code without adding a line. | PR #89 third review |
| L73 | A parser that refuses one part of its input (for example one file section of a diff) is tested with a valid part after the refused one. A problem that a caller can ignore drops data without a trace. | PR #88 fourth review |
| L74 | Names shown to a reader use one escaping scheme, and the label is injective: two different names never give the same label, and a label decodes back to its name. | PR #88 fourth review |
| L75 | For every regular expression or condition that a fix changes, the mutation sweep also restores the old form, and a test fails on it. | PR #88 fourth review |
| L76 | A rule whose result is used in several places is mutated at each place, and each use has its own test. Example: a check that runs both when the next section starts and at the end of the input is two uses. | PR #88 final review |
| L77 | A parser that checks lines but not their order, repetition or completeness says so. It is tested with the input cut off after every line. | PR #88 final review |
| L78 | Text that a gate reads again as code goes through the full rule set, with no list of expected words in front of it. A spelling that is not on such a list is a way through. | PR #89 fourth review |
| L79 | When a marker can be read in two ways, such as an opener that never closes, compute the result under both readings and report the union. One stray marker never switches a check off for a whole file. Where the readings cannot both be computed, L71 applies. | PR #89 fourth review |
| L80 | Every conversion from a glob to a regular expression matches line terminators (`[^/]` or the `s` flag, not `.`), and is tested with such a file name on disk. | PR #89 fourth review |
| L81 | A check for hidden code lists the region syntaxes of every language it claims: nested comments, end markers such as `__END__`, strings, heredocs and conditional compilation. Each one is handled or is a named limit. | PR #89 fourth review |
| L82 | An oracle test covers every form the gate claims to catch, computed and escaped forms included. A form the oracle cannot see is listed. | PR #89 fourth review |
| L83 | A probe that reports "no problem" has a positive control that must report one, and an exception inside the probe counts as a failure. | own mistake while checking a finding of PR #89 |
| L84 | A mode that stops reporting problems, such as a recovery or lenient mode, has a test for each problem it drops, showing that the dropped text still reaches a check. | PR #89 fifth review |
| L85 | Every sentence that says what a check does not see (in a README, a spec or a PR) is run as an example, and a test pins each "not seen", so the text cannot drift from the code. | PR #89 fifth review |
| L86 | A growth test counts work (steps, characters visited) or CPU time, never wall-clock time. It gives the same answer on a loaded machine. | PR #89 fifth review |
| L87 | A check may skip a path because another step binds its content only if the engine itself runs that step. Each skip names what binds it, and a test plants a file there. Example: dependency folders are emptied by the engine before the install, not by the project's command. | PR #105 review |
| L88 | A limit is counted while reading, as a stream, never after loading everything. A helper that the head can push out of memory or time does not become a free infra retry. | PR #105 review |
| L89 | Every read-only mount and every denied write has a test that tries to write there. | PR #105 review |
| L90 | A test whose target changes hands the branch it used to cover to another test, or the branch is removed as unreachable. | PR #105 review |
| L91 | Every character of a character class that guards a boundary, and every minimum or maximum clamp, has a test that only it can turn red. | PR #105 review |
