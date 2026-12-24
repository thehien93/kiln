import type { HashTable } from "./lockfiles.ts";

/**
 * The sha256 of the exact bytes and the git mode of every tracked file under kit/images/ and of the listed spike file. A changed, new or missing file is red
 * (lockfiles.test.ts): read the diff, check the rules there, then update the hash here in the same PR, where a reviewer sees it.
 */
export const IMAGE_HASHES: HashTable = {
  "docs/spikes/container/Dockerfile": { sha256: "25ac185d612288531dfd87fc604b494b3d038b9c84478f2ad2d27fa9ce45978e", mode: "100644" },
  "kit/images/eval/.dockerignore": { sha256: "e66bee1de68a7469835b889bf2d3381f667745656e3d527f6adef323a7978497", mode: "100644" },
  "kit/images/eval/Dockerfile": { sha256: "5bc237829eb015b4b30fc66a540d9c4f6d03a704007dc2f28c62be632f0d0174", mode: "100644" },
  "kit/images/eval/api-key-helper": { sha256: "94c3409ef691a3f349a88f33c51c42da322b32d298920284f16334e838e0a9c1", mode: "100644" },
  "kit/images/eval/kiln-defang-links.mjs": { sha256: "558af25f0929698a205cad1a00b11a1a5ef32353a439996e17a24002c675db44", mode: "100644" },
  "kit/images/eval/kiln-limits.mjs": { sha256: "32057c7e5258e8f67d795902e8ba3c8c11e4ba24d4262a29051c08df0a7d94b5", mode: "100644" },
  "kit/images/eval/kiln-mcp-guard.mjs": { sha256: "8aea788e812c6cee3e12ce56a7e7580e679418fea4919fb451ea71d9f32db68b", mode: "100644" },
  "kit/images/eval/kiln-tree-walk.mjs": { sha256: "73d68eabb51b00779b933ad2cfa6dc74c8f765470455adf39538542175138c10", mode: "100644" },
  "kit/images/eval/npm/package-lock.json": { sha256: "a8254fc2c7fea0b78ce2a47becce92ff872d77a576d12855d41619aed03f2d2d", mode: "100644" },
  "kit/images/eval/npm/package.json": { sha256: "ff9410d62e22cc26e86151fabe0938588c4c6498f084d7a7117a7d8a68454c51", mode: "100644" },
  "kit/images/runner/.dockerignore": { sha256: "dbe9912ac7fe219b60e03507445748dff09cb58c6c029def0bcce13bf50dccd2", mode: "100644" },
  "kit/images/runner/Dockerfile": { sha256: "df749c3e2241612e3926a480c910d347ab8d2a066084905fbf64b51863b8a71d", mode: "100644" },
  "kit/images/runner/PINNING.md": { sha256: "1dac85e0d38aaa7d49ad31c8238c87c2eb69f16373324c1e072dd7fc175463b2", mode: "100644" },
  "kit/images/runner/egress-proxy.ts": { sha256: "90cda50d578f7c669639ebf2d6914aa25af84948c0582224b4e0a6e7fe56983c", mode: "100644" },
  "kit/images/runner/npm/package-lock.json": { sha256: "272a869285943915f458f0aa8c81a5133b70df457503b0e94ddd06ffc51d7119", mode: "100644" },
  "kit/images/runner/npm/package.json": { sha256: "2c6d8a6617e6a41115f786ce5bebfec43c79ea5f117a226c6fc8135441e3e752", mode: "100644" },
  "kit/images/verify/Dockerfile": { sha256: "5d4f51f882a855eed95e903fca286a7ffff887b2d30e5cd8be7712e01f71585d", mode: "100644" },
  "kit/images/verify/PINNING.md": { sha256: "d642cb138090dee085da049fce256a96a7d2ebf87ffbeb03aacdf82be5de03d2", mode: "100644" },
  "kit/images/verify/kiln-integrity-faults.mjs": { sha256: "0a6ff1c8b7a3369bbffe11bb1a48417470392e82840d2201a8c34399cd2de734", mode: "100644" },
  "kit/images/verify/kiln-integrity.mjs": { sha256: "571557c159cc487ebfe8bff8b515d5da88e793e7000324e37e408948032e02cb", mode: "100644" },
  "kit/images/verify/kiln-prepare.mjs": { sha256: "1b7a090c98971d8e405a8de615583acb93d9ecd70b8ac0fbae88d5faa27f08c3", mode: "100644" },
  "kit/images/verify/kiln-read-evidence.mjs": { sha256: "7cc112693a030c0c22fafae03c816faa8df07295b5050a8a9588bb58f4234b88", mode: "100644" },
  "kit/images/verify/kiln-rebuild-guard.mjs": { sha256: "faff7ea0ea3488745925b7bdc974f608a6cd910a5587e6301cbba41bd0689cdb", mode: "100644" },
  "kit/images/verify/kiln-walk.mjs": { sha256: "c7591e419608af927dec9e685e28ac9cb7d79e110ec94049ab579fbf3635ff05", mode: "100644" },
  "kit/images/verify/npm/package-lock.json": { sha256: "87e31539ee131a6ff580d204ecb1c80f07ed8a4eb7617ba9527bbd72c14096f0", mode: "100644" },
  "kit/images/verify/npm/package.json": { sha256: "7908c02044c9a19e4338154deb55c06c082833e20138267b6c09d5c87e485383", mode: "100644" },
};
