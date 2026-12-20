// Paths that configure a CI system. A change to any of them is never pushed
// (spec 7.2): the branch lives in the same repo as the secrets, so its CI
// config would run with them. Matching is case-insensitive.

// Directories at the repo root: the directory itself and everything under it.
const CI_DIRS: readonly string[] = [
  ".github/workflows",
  ".github/actions",
  ".circleci",
  ".buildkite",
  ".azure-pipelines",
  "azure-pipelines",
  ".azuredevops",
  ".woodpecker",
  ".semaphore",
  ".gitlab",
  ".jenkins",
];

// `.github` alone: a file or symlink put there replaces the whole directory, and
// git reports that as a change to `.github`, not to a path under it.
const CI_ANCESTORS: ReadonlySet<string> = new Set([".github"]);

// File names that count at any depth.
const CI_BASENAMES: readonly RegExp[] = [
  /^\.gitlab-ci.*\.ya?ml$/s, // `s`: `.` must also match \n, \r, U+2028 and U+2029 in a name
  /^\.travis\.ya?ml$/,
  /^bitbucket-pipelines\.ya?ml$/,
  /^azure-pipelines.*\.ya?ml$/s,
  /^buildkite\.ya?ml$/,
  /^jenkinsfile(\..*)?$/s,
  /^\.drone\.(ya?ml|star|jsonnet)$/,
  /^\.?appveyor\.ya?ml$/,
  /^\.cirrus\.(ya?ml|star)$/,
  /^cloudbuild(\..*)?\.(ya?ml|json)$/s,
  /^\.woodpecker\.ya?ml$/,
];

function matches(lower: string): boolean {
  if (CI_ANCESTORS.has(lower)) return true;
  for (const dir of CI_DIRS) {
    if (lower === dir || lower.startsWith(`${dir}/`)) return true;
  }
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  return CI_BASENAMES.some((re) => re.test(base));
}

export function isCiPath(path: string): boolean {
  // NFKC too: a compatibility form of a letter must not slip past an ASCII pattern.
  return matches(path.toLowerCase()) || matches(path.normalize("NFKC").toLowerCase());
}
