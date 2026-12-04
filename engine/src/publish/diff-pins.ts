// Every diff the guards run is pinned the same way, so that what they see does
// not depend on repo config, on `.gitattributes` or on `.gitmodules`, all of
// which a branch or a repo setting can influence.

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// Config that changes the diff text or its default format. `diff.noprefix=true`
// in a repo's own config would otherwise strip the `a/` that the parser needs.
const DIFF_PINS: readonly string[] = [
  "diff.noprefix=false", "diff.mnemonicPrefix=false", "diff.srcPrefix=a/", "diff.dstPrefix=b/",
  "diff.suppressBlankEmpty=false", "diff.renames=false", "diff.context=0", "diff.interHunkContext=0",
  "diff.algorithm=myers", "diff.ignoreSubmodules=none", "diff.submodule=short", "diff.relative=false",
  "core.quotePath=true", "color.ui=false", "color.diff=false",
].flatMap((kv) => ["-c", kv]);

/**
 * Global options, placed before the subcommand. Attributes come from the empty
 * tree: a bare repo reads them from the tree HEAD points at, which can be
 * PR-controlled (`-diff` there would turn added text into "Binary files differ").
 */
export const PINNED_GLOBAL: readonly string[] = [...DIFF_PINS, `--attr-source=${EMPTY_TREE}`];

/**
 * Subcommand options. `--ignore-submodules=none` is on the command line because
 * that is the only place that outranks `submodule.<name>.ignore = all` in a
 * `.gitmodules` file, which would hide a gitlink put at `.github`.
 */
export const PINNED_DIFF_FLAGS: readonly string[] = [
  "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
];
