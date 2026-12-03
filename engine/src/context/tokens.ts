/**
 * Token estimate with no tokenizer package. It is a deliberate OVERestimate: a brief that is cut a little too
 * early is harmless, one that is too big for the model's budget is not.
 *
 * Per code point (not per byte, so it does not depend on how the text is stored):
 * - ASCII: 1/3 token. English averages about 1/4, code and paths are denser, so 1/3 stays above both.
 * - CJK ideographs, kana, hangul, full-width forms: 1.5 tokens. Japanese runs near 1 to 1.3 per character.
 * - other BMP letters (Vietnamese with its diacritics, Latin extended, Cyrillic, ...): 1 token. Vietnamese runs
 *   near 0.5 to 0.8 per character, so this stays above it.
 * - astral code points (emoji, rare CJK): 3 tokens.
 * The sum is rounded up. The same string always gives the same number.
 */
export function estimateTokens(text: string): number {
  let sixths = 0; // integers only: ASCII 2, other BMP 6, wide 9, astral 18 sixths of a token
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) sixths += 2;
    else if (cp > 0xffff) sixths += 18;
    else if (isWide(cp)) sixths += 9;
    else sixths += 6;
  }
  return Math.ceil(sixths / 6);
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) || // CJK radicals, kana, symbols, ideographs
    (cp >= 0xac00 && cp <= 0xd7af) || // hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
    (cp >= 0xff00 && cp <= 0xffef) // half and full width forms
  );
}
