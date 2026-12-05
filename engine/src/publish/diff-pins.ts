// Every diff the guards run is pinned the same way, so that what they see does
// not depend on repo config, on `.gitattributes` or on `.gitmodules`, all of
// which a branch or a repo setting can influence.

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// No `-c diff.*` pins: diff-tree is plumbing, and git ignores the porcelain diff
// settings (diff.noprefix, diff.mnemonicPrefix, diff.context, diff.renames ...) for
// it. Tests with those set in the repo, and with all of them removed from this
// file, still pass; the options below are the ones that do change the output.

/**
 * Global option, placed before the subcommand. Attributes come from the empty
 * tree: a bare repo reads them from the tree HEAD points at, which can be
 * PR-controlled (`-diff` there would turn added text into "Binary files differ").
 */
export const PINNED_GLOBAL: readonly string[] = [`--attr-source=${EMPTY_TREE}`];

/**
 * Subcommand options. `--ignore-submodules=none` is on the command line because
 * that is the only place that outranks `submodule.<name>.ignore = all` in a
 * `.gitmodules` file, which would hide a gitlink put at `.github`.
 */
export const PINNED_DIFF_FLAGS: readonly string[] = [
  "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
];
