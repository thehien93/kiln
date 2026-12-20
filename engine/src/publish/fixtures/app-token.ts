/**
 * Fake GitHub App installation token of the format in use since October 2026: `ghs_<app id>_<JWT>`, about 520 characters
 * (https://github.blog/changelog/2026-10-02-stateless-github-app-installation-tokens-rolled-out/). Built here from parts, so
 * that no file of the repo holds a token shape.
 */
export function fakeAppToken(length = 520): string {
  const mixed = "Ab3dE5gH7jK9-mN1pQ2rS4tU6_vW8xY0zC";
  const fill = (n: number): string => mixed.repeat(Math.ceil(n / mixed.length)).slice(0, n);
  const head = `${"gh"}s_1234567_${"ey"}J${fill(60)}.${"ey"}J${fill(90)}.`;
  if (length <= head.length) throw new Error(`a fake app token has more than ${head.length} characters`);
  return head + fill(length - head.length);
}
