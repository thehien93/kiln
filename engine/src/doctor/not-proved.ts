/**
 * What the doctor does not prove. Each statement is printed by `kiln doctor` and has a test in `not-proved.test.ts`
 * that runs the example it describes and pins the exact wording (L85, L113): a change of the check or of the text turns it red.
 */
export const NOT_PROVED = [
  { id: "environment_reviewers", text: "A job with `environment:` that uses a secret is not checked for required reviewers: it is only reported as ci_environment_unverified." },
  { id: "yaml_anchors", text: "A workflow that uses YAML anchors or aliases is refused as unparsable, even when it is safe." },
  { id: "reusable_not_followed", text: "A reusable workflow called with `uses:` is not followed: its triggers and its secrets are not checked." },
  { id: "workflow_subdirectories", text: "Only files directly in .github/workflows are read; files in subdirectories are ignored, as GitHub ignores them." },
  { id: "list_limit", text: "An answer that lists more than 1000 entries is refused, not paged." },
  { id: "install_swap", text: "A directory of the target swapped for a symlink while install runs is reported as install_target_changed only if it is still swapped after the write; a swap that is undone before then is not detected, and the file stays outside the target. Nothing is prevented." },
  { id: "user_token_prefix", text: "A token that does not start with ghs_ is refused by its prefix alone, even when GitHub would accept it." },
] as const;

export type NotProvedId = (typeof NOT_PROVED)[number]["id"];
