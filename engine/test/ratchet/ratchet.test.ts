import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { AGENT_INSTRUCTION_GLOBS, KIT_DIR, loadGuardrailPaths, loadManifestFields } from "../../src/guardrails/index.ts";
import { DOES_NOT_PARSE, findWeakened, lineOf } from "./weakened.ts";

// Ratchet (docs/lessons/review-lessons.md G1, G2): guardrails only get stricter. These pinned lists may only
// change in the direction the comment says; a PR that edits them the other way is rejected in review.
const ROOT = new URL("../../../", import.meta.url).pathname;

/** kit/guardrail-paths may only GROW: every glob here must stay in the file. */
const PINNED_GUARDRAIL_GLOBS: readonly string[] = [
  "scripts/verify", "scripts/setup*", "Makefile", "GNUmakefile", "makefile", ".github/**", ".kiln/**",
  "**/.gitattributes", "**/.npmrc", "**/.pnpmfile.*", "pnpm-workspace.yaml", "**/.yarnrc*", "**/.yarn/**",
  "**/AGENTS*.md", "**/CLAUDE*.md", "**/.claude/**", "**/.codex/**", "**/.agents/**", "**/.mcp.json",
  "**/jest.config.*", "**/.eslintrc*", "**/eslint.config.*", "**/tsconfig*.json", "**/playwright.config.*",
  "packages/eslint-config/**", "**/vitest.config.*", "**/vitest.workspace.*", "**/vite.config.*",
  "**/babel.config.*", "**/.babelrc*", "**/biome.json*", "**/.prettierrc*", "**/prettier.config.*", "**/.mocharc*",
  "**/.nycrc*", "**/.eslintignore", "**/.prettierignore", "**/.dependency-cruiser.*", "**/cypress.config.*",
  "**/.nvmrc", "**/.node-version", "**/.tool-versions", "**/phpunit.xml*", "**/phpstan.neon*",
  "**/phpstan-baseline.*", "**/phpcs.xml*", "**/.phpcs.xml*", "**/pint.json", "**/psalm.xml*",
  "**/.php-cs-fixer*.php", "**/rector.php", "**/deptrac.*", "**/infection.json*", "**/pytest.ini", "**/tox.ini",
  "**/mypy.ini", "**/ruff.toml", "**/.ruff.toml", "**/setup.cfg", "**/.flake8", "**/next.config.*",
  "**/turbo.json", "**/nx.json", "**/.env.testing", "**/.env.test", "**/phpunit.*.xml", "**/psalm-baseline.xml",
  "**/ecs.php", "**/phpmd.xml*", "**/codeception.yml", "**/.php-version", "**/*.mk",
  "**/.cargo/config", "**/.cargo/config.toml", "**/clippy.toml", "**/.clippy.toml", "**/rustfmt.toml",
  "**/.rustfmt.toml", "**/rust-toolchain", "**/rust-toolchain.toml", "**/bunfig.toml", "**/deno.json",
  "**/deno.jsonc", "**/go.work", "**/.golangci.*", "**/Rakefile", "**/Rakefile.rb", "**/.rspec", "**/.rspec-local",
  "**/.rubocop*.yml", "**/.bundle/config", "**/.ruby-version", "**/noxfile.py", "**/.python-version", "**/justfile",
  "**/.justfile", "**/Taskfile*.yml", "**/Taskfile*.yaml",
];

/** kit/manifest-fields may only SHRINK: a field taken from head is a field the PR controls in the base run. */
const PINNED_MANIFEST_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "package.json": [
    "name", "version", "dependencies", "devDependencies", "peerDependencies", "peerDependenciesMeta",
    "optionalDependencies", "dependenciesMeta", "bundleDependencies", "bundledDependencies", "overrides",
    "resolutions", "workspaces", "type", "main", "module", "browser", "types", "typings", "exports", "imports",
    "pnpm.overrides", "pnpm.packageExtensions", "pnpm.ignoredOptionalDependencies", "pnpm.peerDependencyRules",
  ],
  "composer.json": [
    "name", "type", "require", "require-dev", "conflict", "replace", "provide", "minimum-stability",
    "prefer-stable", "repositories", "autoload", "autoload-dev",
  ],
  "pnpm-workspace.yaml": [
    "packages", "catalog", "catalogs", "overrides", "ignoredOptionalDependencies", "packageExtensions",
  ],
};

/** AGENT_INSTRUCTION_GLOBS may only GROW. */
const PINNED_AGENT_GLOBS: readonly string[] = ["**/AGENTS*.md", "**/CLAUDE*.md", "**/.claude/**", "**/.codex/**", "**/.agents/**", "**/.mcp.json"];

/** The Kiln repo's own guardrail list (.kiln/guardrail-paths) may only GROW. */
const PINNED_KILN_REPO_GLOBS: readonly string[] = ["spec/**", "kit/**", "docs/lessons/**", "docs/specs/**"];

/** Lessons are never deleted or reworded (L17): sha256 of each rule's text in docs/lessons/review-lessons.md. Only additions. */
const PINNED_LESSONS: Readonly<Record<string, string>> = {
  G1: "57bca306427a6dd11f8f0f832321f4e7160e8c63f24b267418a83f820d935e6b",
  G2: "3b742b0d4bb7a83ad3cbb1c5fec24a8460e159c0c3b242212c2f76eeeba85004",
  G3: "bdd8fbab217b4ba28df45319a2d01ea4a5240617baad1317a031c5e4fe7cdcc1",
  L1: "4a55e5a31128e3d31df4d40784ebbea1ddcbf2eb7800cf7998f2c7b33850e1c0",
  L2: "7f146126a6a7a640d8cd1e112e534107dc1a2865d83fbcbbf06e945cbc123efd",
  L3: "71b90f28b2b7fce2853c6bdcd1faf21fdf04f8879e23fc1ddd9bcdc44170401c",
  L4: "c74477dff151121f3fab5492a2c2f48f6f4624beb75dee79105af75c3b62b4c9",
  L5: "9f8f40cd91088082de95801824de275606fde595a751d17138ecdfc69ec419a4",
  L6: "516e6cc49dda88415aa3897b811e71d518f2f715f3c6632eddf4d7ee71f33df6",
  L7: "c49dee757aec9fd9590a9e3428c30f13ec25e468f395f73a0d89817930e47062",
  L8: "91cbc6c6a35cdb3b1ba1ed28aeffbc2a0d7e3400235a4cc4136829fbddbe1e85",
  L9: "ff3196c41712d1859676d311094e0ba86fefbf0dff4624258dc81addd7bc1dfb",
  L10: "ebdf3e899d581c30196319db4eedc5054c5361cf5b52b2e7e803de62e13cca44",
  L11: "168973db823311fded17d4ef38c48719781981c57d4ca62f4d845acf2f97d636",
  L12: "f3f8a63de4c9d00dff6d1f44e2a45e2821344e6c8abdbd2fc4639a4353d6c7cb",
  L13: "3b61bd0aacb978108635c661af2f5a7a320a4da1fe7356c612b5d26b5eb86dba",
  L14: "4854d63cb569f268b97c3e40dbc3e4b4358b62f3c962a7750b895059a35a6f70",
  L15: "d26e76a3cd945f4d3e3f7ba9a850e2d15adf52366692a7bb37dd1c1e54b13425",
  L16: "e1ea4b1aca5a79870c733b64ea34327db0e925eee0a899dea218ea4ae1c5a0b0",
  L17: "710a827da15f2bdadf39869794d4cb934b8fd3dcf139213a34b37bc9220717c6",
  L18: "dddb0192ea434aa5c60304123819dc701f88dd98f5c6e076762a3f19d4e2ec9a",
  L19: "8696223a161a353c5c0eef8a6c9f4882ffe6b9731935d5ddba38de9578d900bb",
  L20: "43d3f032e78598eb79fc8c644a4036d208b4c0987dfae149e12e3292de659f45",
  L21: "6f2e8fa3ae1a09871b5c4f258dd8263a5a91e80f09c3b4041a55194e4f1433b9",
  L22: "26bb1709c5af00e298ece99b7afbe8e606731660b43247ed5546746dd380ce81",
  L23: "907be7dc17045ff4a46bbb1f75b1e40a3a37b72df458f1142d8138dfbc09abd3",
  L24: "dba0b733cab7f6412db24d0b39bb0169cd83fae2053d6755c65246a0aabf667f",
  L25: "99eb65803c880a68350873035da210661b0dcd9326677c8984436f9a329b670b",
  L26: "8a614b9ea4afb5228e0e304ab676377b01b7d4260efa3476c2ae485e2da618a6",
  L27: "f1f97760ab95fc4557e8fe09b660c88ddd0a46f0a70b23296ec2286e492ac011",
  L28: "7c30ab6b859d38f36cda7db9f23eae13d0303827c7209b1310e504b423d689e3",
  L29: "d8e16c9d3257226b68078974ed4fef0c28865d6031f0eb0b52ad1de2aeb9b316",
  L30: "d7da07ee41cc873809209f20d2497770fc6cb4a1fd9ee211e876c5492fce0ecb",
  L31: "1a5a961cfc4b4391614910455c6553b178defcd08924e93d546014147b845dd5",
  L32: "77a403c0eeba96535884d3bec4e14af56a981763e7c12d8515843ab3679a61bb",
  L33: "0f006a166eae27815bd327c9f9d733133cdc9d14e25a73a836551675442ab9fc",
  L34: "546eeb4b529375f0da42b47848f32cededd354956beffd7d049c0fb8065c75d3",
  L35: "993ce34622ede5ccc6bc486864e13d4ae3f9a7b33246684e15251d4234758645",
  L36: "dee377077c4e41aa566d9f0c97385bd280525fd77f93bade8d67fd9d491335a0",
  L37: "87b78ad865dddea35c987e6bdfb13ed83aa27e304b34660df813aed70a71f87b",
  L38: "87fd23a49194e306d8c26498e9a3c993df5147f91ae823599b8f0b92f678413b",
  L39: "90206c6b32e7091d7f88933e4fb9c96c1a1cf6d3ea98541f40191c4aec57ac7a",
  L40: "8b948922540ecd5109f38830f0307fcfe3fcf2cd7dd6ef0940d6dc3ffd5d647d",
  L41: "e24e2001a3f6addfc609f490c70acd3b7b5f0c755589947e454497ecee8b75fb",
  L42: "fdf44fa21562446736cc38fad666c7fcfb6941820c58893ab5eaa1c6857926f5",
  L43: "1d62fb2404fd0c0d50766b2b6bcd8277aa786e4a2c20b5ddd3a332d0d8a81e43",
  L44: "1df9abf3785a43ab38974d474b025be49aad3b9f5b7898325d007a57172e1c42",
  L45: "6cd0be33495153f89ad38d88b9761e0883f129b4a4af8ad5fa98a0add5cadb41",
  L46: "19573431450e76de0b906ebe7320fa3e612cd5c863e92fb284bd195d931e07cd",
  L47: "d2f3a958bda912c5b27cf877830c889957c9d5c6054e897f1856b261074d7d49",
  L48: "9ba3cc5de48b53aafcbaa9f97758f69ad9db76a70f3049569e1849cde182b860",
  L49: "39536215d26d9860b83acb297d01f6d5c81e941f20e6a92ddd2a23bafd50f319",
  L50: "76f768cfc3b142fb43650f5f266e3830ad93c4acbdaa28f56b179c2d0400f934",
  L51: "663aeb1c3f63e573c2d0f4d2357c06cd9d5e28ef8c5c656c306000ecc7a60a15",
  L52: "671d24dedca054364760a0067f9dbcd100d0973349c111e6e918e3d0e3ac79bf",
  L53: "6ad57b5dba1a02d6eb5a0c26bab0cd5c01b41dbde67507942f669586dbfbdd05",
  L54: "57d91689e07d27dfb2bb6f6085ee2449aec644252869cd50f5aecd13fa052e80",
  L55: "7745e07e188a3b2d9395576a23211a78a32676029875e71b5220040f0a5c2129",
  L56: "67efdb3add88f7a772ad0a072949b0c6533f6b7677f7d022592828f6935412c0",
  L57: "359601354d39e7d05fc5173643bf36362aa1618de0e464960c19ee7b86cd2be5",
  L58: "f5032cac53e6bd43f23c85872fc4d8ec7722eaed9154ae4329dcc73fbb831f1a",
  L59: "a60edb49345e422db5e928e591417f07b0f2f4ee7db2d77aed736b2b4f56da0e",
  L60: "04a9bb35f685594c05a3a58fcaba2c08b4498fc506d56e13f25eb2f7d3b93632",
  L61: "70cefad09986cf2f85c820e9df67691171ba16d40c0ac5ae4b9b3a2a216f0476",
  L62: "5362bc8a21d3ab6fb3f548af4f0971c24eadec5071504d9034723a1814e87daf",
  L63: "f61ddf0d6bc0391ed8389de56dfb123f4caf9a94ce022dcce519016ff38767b6",
  L64: "2fc2131da31f5cf51a68908f409babf5f1c1c88373d84df3c9f08b12cdfb3121",
  L65: "4487adaab3b64d54723040642caa5afe2f414bdfb7336fb3f61f8e0cf2c22307",
  L66: "b461010f64c4f53efaf65c46ba749ff5cfa0c5df4ffa01b6fd951b0b0a00cdc2",
  L67: "593356a5c3a36da4242731ce169e7151aad36ccb7338b77f28f09d157a318a87",
  L68: "c97087ac25982a33403e1ea9d9fafe9888244c7e375e573f482cb615d76c92bb",
  L69: "e4906de24142ca43840a11e1c505673735a337c16bca1b5068cdaa51a612d2ef",
  L70: "d144a1db94b27abc5b61b8766dabc07da232b14a177b39dd48e987ca05f2d339",
  L71: "64c574cd28848f9c5f7fbded0e20ef33391b77a5a8c07455f2c6a314aa6cc249",
  L72: "37fdccbe9731e6e4ac42bbcff71885a95db5a67cc9a7e384fbeede54628f4650",
  L73: "91db4c5a3a653e30d43a4da286f05af6884203c6bc60848ae64a3c88e5ab00d7",
  L74: "7a412aa83d0fd583a2d3bc368168b3f766879b6c7cb6c8fe3d709e2f59d3fb2b",
  L75: "2bec32c0d9fefd7facd6bc55583638e9ccbd7fabd0f48c88f23c16d5bedd02e3",
  L76: "01cd6418411ad329453fd58431ebcedc2b1e975e1032f8558a240f4dcb365261",
  L77: "fbd6746bffdaae76e9c93a143f86f4647874d8c752699d06597cc25b24f4a27e",
  L78: "0f1e615a7e60544457069800e4a70123208b550d37f05d6c9d0c5a850e11c549",
  L79: "9002512b1c46ea0d3d15f004c3adcba389a547c430ddbfbff17ee779ff9aa3ab",
  L80: "8f0324e5ee9258cd839937d9815726938a1f7d5cd4fa038e7920fb42bbe9e1bf",
  L81: "01fde009faf309a2e32f15e017830c8500eccbd384986333dedb692a3b30f774",
  L82: "c4ce9708f96050ea61674ddaf21066c73499c1958bcd92ae1f3390ebf6fb3e0b",
  L83: "1fba4638ea5fb81c77ff31169793f546dcfded449355716e999c33d5900eff6b",
  L84: "e1383cc11c7d95f2d45cdbecfd9fe3b2c059fe37f3e75b7dfed875805af67358",
  L85: "0ee15bb6c45b6475ae11263755962ae9e5d1cdfc18b484e486e8c1464f0bdeff",
  L86: "bfe12b6c50ca88d9926a8f81a74ec04a7f718c97ec50510b55b9d3ceffb81a43",
  L87: "69e7bd1b9ce03d325b8dd4ca216a1cf5fd33bf7e142b31ab7bbdf9c9d3f1c53c",
  L88: "610977b9fa477790e6b65820acfe09d3fb0eacf4574d67a88db7e983c7b6e431",
  L89: "f45f91500dc4e1727df41b322b74d2e2fdfdf8a24ac5cd61fedb497ab408f7f5",
  L90: "2c1aa48155061ffc2605d193418b98f3cd67880525ffc4d17f25d51ae15edd0d",
  L91: "58791a35d16bf12c5fc1d6413f0caec8fa62e4902ba1e68d3df2ee803381884f",
  L92: "d7935c0c7fdc9dcffd8a7880d1bb111253ad449f116b095d1085896f611282be",
  L93: "1333b13fadf64e840391e650e6b9ed4fa49aa72b11ad57f5fade3269d23edbf7",
  L94: "f9d0dcadcb31fd6d94db55ebab32a190bf960b6ead63bfd096e206021d685a05",
  L95: "046042053db4675e6b10df83f5189c460bde19750c231fbd750da50d746510a0",
  L96: "b7cc49eb8e50e240513c2698cb181221319f1ad35974de0a7f2a9f6626596348",
  L97: "d7ec40761c7ddc1dfc1788184cc5434f173ab05718399eb466fca9dfe2adb8c9",
  L98: "3bd0b68105cb2cd9f0f38fb3e401124d6318ddef183cb3809053bbdf3fe3d14d",
  L99: "f35df93789aa5a1286643e41dcebf2834cf9d5805375fe43d063ad3e52d31af7",
  L100: "2d4bb71b6d03708e3cdf6d83abd77d80c3757ef175e5d923640271b0bec09840",
  L101: "06331d1f570fe6166f085e516a715cca70e6943d3c97271f138be0a0095c1fc5",
  L102: "4c19799483e6ee002f17c29dca783b3c1da0787df96806f2101f1e88991cd9f1",
  L103: "d57348a88d028e1dd959070da9a3815bd8c7bfb98d883d61c79bd2593e15bbd9",
  L104: "1637a6cd61a625f18ecc10b5323f4ecee0f9a5b0cf72f82b54cc20a84da72e6b",
  L105: "9771e34c28e731c142082cc9d69b9df610374f3e944ed7d892ee00d2d090894b",
  L106: "31e197ae3b7c08d1c964706e448959a59632a24c7874c32c3a1618328923cb5e",
  L107: "ab312beb2b82bccff3776c401162c45aba6e46bcb183acaf714787f01ae5ed77",
  L108: "d011a76d0b8b08bd54df962959beb958299707b73bb4941f569d5e33df762181",
  L109: "4a55130e50d2b955e4d90bb3d553f65b844748daadd99b35e576f26021dd21d1",
  L110: "56f8eb432b12dcfbbd456aa51c12c5e93064e19d09f988ef8864290fbdd77104",
  L111: "5b12be861c81253b0e8590852c9bf664a870bd45dd89b36abf6f2a095ceb7016",
  L112: "46294b00450d071c60c5fa247d3a96598373dd47cff8703b4d01d6be9804d696",
  L113: "06033cebeb013a0e2b3ffe52c40f12364b9abfb762e313075855f5e86adb1878",
  L114: "9359f82c0fb69f52f184cd3a4f95e09fbedea8fe3f8a2b86df328bc7663bacf0",
  L115: "a4cf916583136248b805a1e2c8d34bbb52f912b01fbbaed9d24fe56b47679e46",
  L116: "7b97714427eb9f5756e8dabdc293b682e96713f5a5050bf7e75ca2f925ab4ea8",
  L117: "120ef5660561ee6ee3a47c96237079df2a8c403db4d049d586a801d209340df2",
  L118: "204c524bb429075f1fccfb84c8df26beaf3c656410aa2a9f98008e680749087c",
  L119: "d3b77504632273c4c2e0f99d602965334a70203b1bc223253ea4c44b6ccced90",
  L120: "6b92efb902558f52c3caf7301b483f28631384d6e17c455250e5bb73996af5e7",
  L121: "5f14ae9ff73d69db82d93bfa5e3ac43716d7b1bf7be43fc48d7001a2bde17f26",
  L122: "ff5c8ad5245319f302a2d426ddb614bc4900758570721eb704f379467fe43060",
  L123: "26a4b25d77d06a0d7c5c277dc6bc597448bb34197509756d7917dfcc7cc4f4d1",
  L124: "7ffad3faba04c700ea53da3685245bb1132b9f5029e09560a26a8fbe0813d8e1",
  L125: "4160faf5129a8ae23109a96c8e90c84f66998106da45b4d5f7aa6884bce5a014",
  L126: "a223c169d17fff28f26a5e79d274e451ce8faa607a8da21f4d5530cabddde4cd",
  L127: "1a698ef49bb9359c412256ae3516f1df3246d5fe9442ffcafbe03092fbf6bf9d",
  L128: "07aa2bdf8a72a285a3afa8250b9a1e9f043a5b36a41524d9ab772236ef44c98a",
  L129: "a0a158e2a61f24277f7ecaf42cad4ea79c53a3c63db7a64015bcc38cbf34fe38",
  L130: "d32c1e934bf4f0aa98b46e4d0391b35c9e9b6b4cf8ade763b08b348fa0cd623d",
  L131: "4dd93637f59e10ccf5bf6bed21353f287bf53162347fb11dde946bbd53e99c0b",
  L132: "9cf33db8a3715b379bb427a5692b65714a9efde9b88f53950e7cd81f3eacb0f8",
  L133: "15004ca6e41e5aeda5a612ed14b3d8b30d4d15e9798c342575578e77aeedcf4a",
  L134: "eba6e1c259b9b3cd1566dcca532838db5b44b629f8e114edb7e589964c57c20f",
  L135: "9e4c5719bc9f497f85abb647cbd1cfcd72c9f0aba5d4c7ce56f8054ce94987de",
  L136: "12c2ecc4424071dd75d56c49b4326e6c84225ba79bd65724ac0853b03b7b438c",
  L137: "9cdefb4b26d435e5d5fcb0cde8aa752f816b3443ccd57c8dcc7c593d1e09c6b9",
  L138: "7d2274ccf5553f88702f492efdcb4fd53955b45d394957acab66cfde63172c46",
  L139: "497b88aa603a2fd4e7ced932c0f3aac7cbe8b0d4f6531b7ce59929631ea17991",
  L140: "7eb359e0cc718c47b13f3c80ee9f1e95d2bb8ab36497a60ece2896aceddba782",
  L141: "3f89351a6cafdbbf249d195c15ef67783e79dc14e9a0502f98ddaa93f917e4df",
  L142: "2adadd1f51c34b8e1d42422194e9a9837111c5b5cba0ab5fca1f0a0dce15f7c4",
  L143: "1e5f4f70f3563b1262b4db341f95df6a6814126907ed500a7e0c167e60193a06",
  L144: "165d4a80ce09ff81f791b1295fabb6778b85b385da592773ede29fa4e52f08e1",
  L145: "a3538aa53a78206af1a2ccdb34387f97b221680d16e71a7ff78ec8938261671e",
  L146: "a08b10e27e82aa03f86dacaef57375a7e56a859e6812fa8bc98f7cf362d37fff",
  L147: "bab6ddd7ad0ecd1cf8e0413c066414ff81d75db8e2ec469bea1dceab6de2247d",
  L148: "4b4ee3a6f616bb2299fdf6539f83a183c2d8f6f39bcaf587929e39c1edf4d4f2",
  L149: "9b4fc7acf2d3ac1237853723d15ca6612b087591c6b4eea6a236c8f0f40968ed",
  L150: "47c0cacbc6a95e3fff555f6de716c59331517ae17ab48c28ada26fb7be0791d2",
  L151: "6d1e6085b2a35b3041e8ea585dbd36f47fe7ba7bfbeb7dd0370f7a6154371b90",
  L152: "d680bb8cdb907853eb6d1b720bbee1562e2c6f76a766150c8155e106939c0716",
  L153: "c8b24fae1f9423d403451b4708b78dfdc604fd0ee070324d62184975d033ee14",
  L154: "184a1244305bb40e8df4ae8b1f6a2c342bfbe95517f3fdb6c55adad3958c043b",
  L155: "fffd7142d2ae3d1c0cdeba524a87f4cc15513ed636b3e043f34fab917b8cf7d6",
  L156: "6a88d2401ca2a00ec3f9b9dfecadfde849ed836df201c860563262d36de213da",
  L157: "ff4b790f5a92b8268304aefc232cdc61625e2a92ab773f848d8528126df115f5",
  L158: "3fff2063779f134bba32489e04f26229054221e55f98f7a67a77aaaaea118990",
  L159: "4dace9432a29e6a4e9df109c4693d090519fa598178b7f54108b65168b91c133",
  L160: "5ca32db11859cc1f8bb4aecdedd040b8800c85bc2a5d68b34873d7457fed0085",
  L161: "2cb9a8df423cda782f3867987dc2a25a1f63e8a5a4f381139bc2fe485e601e28",
  L162: "19673f98586e68d8c1ebb855ce0ce444253431d31d0807158facef1ff4322e92",
  L163: "85789904a3cd59bd373aaadecf2485381136b1617bab86a50b698f5d5ac6526d",
  L164: "03cb8bb4d3df74840dbba529820914415ee00b87bdd1a256c726cad3631554a3",
  L165: "44a482022af1213414e91ef2ecee633c8e8ea8cc39431cceea9fe8132fcd3279",
  L166: "6b3396863c3442b5fb3c803ecb868ad12eb2cfa9c63453a4e82f09bc2c50a2e7",
  L167: "9118da58f79a0a2ef5f1476ee27b9d552d0c4cb1216e6007550bbbf4978d44d1",
  L168: "17f5fa1babceec00bc9c99068f1596484dd60c4ef1a730bd4581388c6e9cb44e",
  L169: "4c5a93da531808b91135ee9da45f4c3c1cf00d168619b457d0c802a78a26e1ad",
  L170: "b39ab829689e19e7ce4f17cc11aa3b970285389e6543b06e99d25167d6af0020",
  L171: "de7f01931fc645f7e3f1497975b108f82c7d306fd31497a8c5dcc3dbd5c6b357",
  L172: "d0de87805ea24a9451b3139d5e484df515a73bcd00b64b83585771ad124ce545",
  L173: "6f713314dc465f9e6cc3e5f433aff334007557214c9a60f8bb4847498c04bf73",
  L174: "cb04bd08a161ad805afc17c82bdfd4c201eab4c9ff5d2c09641fd0f58a5db804",
  L175: "3baf504e638787fe13105100b423cf0ecfa6ad3701c6e0fb1fa91693afd09630",
  L176: "0495072aad91fc5a8622f85ac3acb9c99f3c73bb3968ff732d15aae435938013",
  L177: "237a82de8b567e62fb1c91e9fb6e3ee206624cf108aaf69965be18bf1a8e9d2c",
  L178: "f06c651650abcf5e6b1fa6ea8482dee4d9adc1d90c4c9cd83429448cdc48b93e",
  L179: "8bcab89792066509c0959954fc6ad161222ff611e511cf28ff74322da6577335",
  L180: "e98a252a317ea9df13da4a16c45988f5510c1ed4354d86b983230c92e5788ed5",
  L181: "b9abac40eadb1b1409c051695356030cd44bf9dd297d944f1c683b64cee4e52c",
  L182: "782cf251b188fbe9178ee28951cc5c06cb51906d4964d6a8b8d186134784de21",
  L183: "aa2290658a09b6bb4113d4df674c9cf27fe079036dd5dfd335f0a2bbecefda00",
};

/** A lesson's text: the bold G rule line, or the rule cell of an L row. */
function lessonTexts(md: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of md.split("\n")) {
    const m = /^- \*\*(G\d+)\.\s*(.+)$/.exec(line) ?? /^\| (L\d+) \| (.+?) \| [^|]+ \|$/.exec(line);
    if (m !== null) out.set(m[1] as string, (m[2] as string).trim());
  }
  return out;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const dataLines = (text: string): string[] => text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
const lessons = (): Map<string, string> => lessonTexts(readFileSync(join(ROOT, "docs/lessons/review-lessons.md"), "utf8"));

test("kit/guardrail-paths keeps every pinned glob", async () => {
  const globs = await loadGuardrailPaths(KIT_DIR);
  assert.deepEqual(PINNED_GUARDRAIL_GLOBS.filter((g) => !globs.includes(g)), []);
});

test("kit/manifest-fields takes no field from head beyond the pinned ones", async () => {
  const fields = await loadManifestFields(KIT_DIR);
  for (const [file, list] of Object.entries(fields)) {
    const pinned = PINNED_MANIFEST_FIELDS[file];
    assert.ok(pinned !== undefined, `new manifest section [${file}] takes fields from head`);
    assert.deepEqual(list.filter((f) => !pinned.includes(f)), [], `[${file}]`);
  }
});

test("AGENT_INSTRUCTION_GLOBS keeps every pinned glob", () => {
  assert.deepEqual(PINNED_AGENT_GLOBS.filter((g) => !AGENT_INSTRUCTION_GLOBS.includes(g)), []);
});

test("the Kiln repo guards its own spec, kit, lessons and design spec", () => {
  const globs = dataLines(readFileSync(join(ROOT, ".kiln/guardrail-paths"), "utf8"));
  assert.deepEqual(PINNED_KILN_REPO_GLOBS.filter((g) => !globs.includes(g)), []);
});

test("no lesson is deleted or reworded (L17)", () => {
  const texts = lessons();
  const changed = Object.entries(PINNED_LESSONS).filter(([id, hash]) => sha(texts.get(id) ?? "") !== hash);
  assert.deepEqual(changed.map(([id]) => id), []);
});

test("every lesson in the file is pinned: a new lesson adds its pin in the same PR", () => {
  assert.deepEqual([...lessons().keys()].filter((id) => !Object.hasOwn(PINNED_LESSONS, id)), []);
});

test("the reviewer's guardrail diff covers every guarded location of the Kiln repo (L18)", () => {
  const reviewer = readFileSync(join(ROOT, ".claude/agents/kiln-reviewer.md"), "utf8");
  const step = /^6\. .*$/m.exec(reviewer)?.[0] ?? "";
  const dirs = dataLines(readFileSync(join(ROOT, ".kiln/guardrail-paths"), "utf8")).map((g) => g.replace(/\*\*$/, ""));
  assert.ok(dirs.length > 0);
  assert.deepEqual(dirs.filter((d) => !new RegExp(`[\\s\`]${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\`]`).test(step)), []);
});

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testFiles(p);
    return e.isFile() && /\.test\.[cm]?[jt]s$/.test(e.name) ? [p] : [];
  });
}

/**
 * Data uses of the words skip/only/todo in engine tests, reviewed one by one (L23): path -> exact trimmed lines.
 * Every other use must be an allowed form. Adding an entry loosens the scan: the PR says why, and review checks it.
 */
const WORD_EXCEPTIONS: Readonly<Record<string, readonly string[]>> = {
  "engine/test/kit/secret-scan.test.ts": ['const result = scanTree(root, { skip: ["node_modules/"] });'],
};

test("no engine test is focused, skipped without a condition and a reason, or left as todo (G2)", () => {
  const files = testFiles(join(ROOT, "engine")).map((file) => {
    const path = relative(ROOT, file);
    return { path, text: readFileSync(file, "utf8"), exceptions: WORD_EXCEPTIONS[path] ?? [] };
  });
  assert.ok(files.length > 50, "the scan found the engine tests");
  const hits = findWeakened(files).flatMap((found, i) => {
    const file = files[i] as { path: string; text: string };
    return found.map((w) => `${file.path}:${lineOf(file.text, w.offset)} ${w.reason}`);
  });
  assert.deepEqual(hits, []);
});

// L14: multi-line, aliased, computed and reformatted forms, not only the one-line form.
const WEAK: readonly string[] = [
  'test.only("x", () => {})', 'it.skip("x")', 'describe.todo("x")', 'test . skip ("x")', 'suite.only("x", f)',
  'test("x", { only: true }, f)', 'test("x", { skip: true }, f)', 'test("x", { skip: "later" }, f)', 'test("x", { todo: true }, f)',
  'test("x", {\n  only: true,\n}, f)', 'test("x", {\n  todo: true,\n}, f)', 'test("x", { skip: true\n }, f)',
  'test("x", { skip: 1 }, f)', 'test("x", { skip: 1 === 1 }, f)', 'test("x", { skip: SKIP }, f)', 'test("x", { "only": true }, f)',
  'const o = { skip: true };\ntest("x", o, f)', 'test("x", { ...o }, f)', 'const t = test; t.skip("x")', 't.only("x", f)',
  'test["skip"]("x", f)', "test['only']('x', f)", "test.todo`x`", 'test("x", async (t) => { t.skip(); })',
  'test("x", async (t) => { t.skip("unconditional"); })', 'describe("x", { skip: true }, () => {})',
  't.test("x", { only: true }, f)', 'test(\n  "x",\n  {\n    skip:\n      true,\n  },\n  f,\n)',
  // Second review of PR #90 (L19): fewer arguments, aliases, any callee, shorthand and computed keys, other member forms.
  'test("x", { skip: true });', 'test({ skip: true }, f);', 'import { test as t } from "node:test"; t("x", { skip: true }, f);',
  'const t = test; t("x", { skip: true }, f);', 'run("x", { skip: true }, f)', 'const skip = true; test("x", { skip }, f);',
  'test("x", { only }, f)', 'test("x", { ["skip"]: true }, f)', 'test?.skip("x")', '(test).skip("x")', 'const { skip } = test; skip("x")',
  'x = y++ / 2; test.only("x", f)', 'x = o.in / 2; test.only("x", f); y = 1 / 2', 'x = $in / 2; test.only("x", f); y = 1 / 2', 'const s = t.skip; s("x")', 'test?.["only"]("x", f)',
  'test("x", { skip: true && "r" }, f)', 'test("x", { skip: !!1 && "r" }, f)', 'if (true) t.skip("x");', '`${ test.only("x", f) }`',
  'const msg = `a ${b} ${test.skip("x")}`;',
  'import { test as t } from "node:test";\nconst o = { a: 1 };\nt("x", o, f)', 'const t = test;\nt("x", { ...o }, f)',
  // Third review of PR #90 (L21): indirect calls and empty reasons.
  'test("x", (t) => { t.skip.call(t); })', 'test("x", (t) => { Reflect.apply(t.skip, t, []); })', 'x.todo.apply(x, [])',
  'test("x", async (t: TestContext) => { const f = [t.skip]; f[0]("x"); })', 'test("x", { skip: x && "" }, f)',
  // Review of PR #93 (L22): every binding form, and a reason of spaces.
  'test("x", async (c) => { const { skip } = c; skip(); });', 'test("x", async ({ skip }) => { skip(); });',
  'const body = async (c) => { setTimeout(c.skip); };\ntest("x", body);', 'const body = async (c) => { Reflect.apply(c.skip, c, []); };\ntest("x", body);',
  'async function body(c) { c.skip(); }\ntest("x", body);', 'test("x", async (c) => { const { skip: s } = c; s(); });',
  'test("x", async ({ todo }) => { setTimeout(todo); });', 'test("x", { skip: x && " " }, f)', 'test("x", { skip: x ? "  " : false }, f)',
  'const why = gone && "   ";\ntest("x", { skip: why }, f)',
  // Review of PR #93, B6 (L23): any later use of a bound name, quoted keys, bracket reads.
  'test("x", (c) => { const { skip } = c; skip.call(c); })', 'test("x", (c) => { const { skip } = c; void skip.bind(c)(); })',
  'test("x", (c) => { const { skip } = c; [skip].map((f) => f()); })', 'test("x", (c) => { const { skip } = c; const g = skip; g(); })',
  'const pick = (c) => { const { skip } = c; return skip; };', 'test("x", (c) => { const { "skip": s } = c; s(); })',
  'test("x", (c) => { const { ["skip"]: s } = c; s(); })', 'test("x", (c) => { const s = c["skip"]; s(); })',
  'test("x", (c) => { if (gone) c.skip(""); })', 'test("x", (c) => { if (gone) c.skip(); })', 'test("x", (c) => { c.skip("why"); })',
  'test("x", { skip: x && "\\t" }, f)', 'test("x", { skip: x && "\\u0020" }, f)', 'test("x", { skip: x && "\\n" }, f)',
  'test("x", { skip: x ? "\\x20" : false }, f)', 'test("x", (c) => { if (gone) c.skip("\\t"); })',
  'test("x", { only: !ci && "focus" }, f)', 'test("x", { todo: x && "later" }, f)', 'test("x", (c) => { if (gone) c.todo("later"); })',
  // Final review of PR #93 (L44): spellings that hide the word.
  'test("x", (t) => { t.\\u0073kip(); })', 'test("x", (t) => { t.\\u{73}kip("why"); })', 'const f = te\\u0073t;',
  'const k = "s\\x6bip";', 'const k = "\\u0073kip";', 'const k = "\\u{73}kip";', 'const k = "to\\do";', 'const k = `sk\\\nip`;',
  'test["on" + "ly"]("x", f)', 'describe?.[mode]("x", f)', 'import { test as t2 } from "node:test"; t2[mode]("x", f)',
  'test("x", (c) => { c["sk" + "ip"](); })', 'test("x", (c) => { c[name]?.("why"); })', 'test("x", (c) => { c[name].call(c); })',
  // Review of PR #97 (L46): the object is not guessed, so every callback shape and alias is covered. L47: CRLF continuation.
  'test("x", c => { c["sk" + "ip"](); })', 'test("x", async c => { c["sk" + "ip"](); })', 'test("x", (c = other) => { c[name](); })',
  'test("x", (c) => { const u = c; u[name](); })', 'describe.x[mode]("x", f)', 'test("x", (c) => { c.mock.fn()[name](); })',
  'test("x", c => { c![name]!(); })', 'test("x", c => { (c[name])(); })', 'test("x", c => { c[name]`why`; })', 'test("x", c => { c[name]?.call(c); })',
  'test("x", c => { c[name].apply(c, []); })', 'test("x", c => { c[name].bind(c)(); })', 'const k = "sk\\\r\nip";',
  // Second review of PR #97 (L47, L48): code that a lexer took for a regex literal, casts, generics, long gaps, indirect calls.
  ...["obj. in", "obj.\n in", "o?. delete", "o./*c*/in", "x.\nreturn", "\u00e9in", "obj.\r\n in"].map((left) => `const a = ${left} / 2; test.only("x", f); const b = 1 / 2;`),
  'class A { #in = 4; m() { const a = this.#in / 2; test.only("x", f); return 1 / 2; } }',
  ...[79, 80, 81, 5000].map((gap) => `test("x", (c) => { c[name]${" ".repeat(gap)}(); })`), 'test("x", (c) => { u[name]/* ' + "long ".repeat(50) + '*/(); })',
  '(u[name] as any)();', '(u[name] satisfies F)();', '(<any>u[name])();', 'u[name]<string>();', 'new u[name];', '(0, u[name])();', '(a ? u[name] : b)();', '(a || u[name])();',
  'Function.prototype.call.call(u[name], u);', 'Reflect.apply(u[name], u, []);', 'Reflect.construct(u[name], []);',
  'test("x", c => { const g = c[name]; g(); })', 'test("x", c => { [c[name]].map((g) => g()); })', 'const { [name]: g } = u; g();',
  'const k = "sk" + "ip";', 'const k = `sk${"ip"}`;', 'const k = ("on" + `l`) + "y";',
  // The value behind a key is known only for a name declared once, by const.
  'let skip = gone && "no docker"; skip = true; test("x", { skip }, f)', 'const skip = gone && "no docker"; function g(skip) { test("x", { skip }, f); }',
  'test("x", (c) => { if (gone) c?.skip("no docker"); })', 'test("x", (c) => { if (gone) { run(); c.skip("no docker"); } })', 'test("x", (c) => { if (gone) run(); else c.skip("no docker"); })',
  'test("x", (c) => { if (gone) c.skip(undefined); })', 'test("x", (c) => { if (gone) c.skip("no docker", 1); })', 'function g(c) { if (gone) c.skip("no docker"); }',
  'import it2 from "node:test"; it2("x", { ...o }, f)', 'import * as nt from "node:test"; nt.test("x", { ...o }, f)', 'test("x", { [name]: true }, f)',
  // L24: one case per rule that only this rule flags (each was a surviving mutation).
  'const k = `${"sk"}ip`;', 'const k = " skip ";', 'test("x", { skip: NaN && "no docker" }, f)', 'test("x", { skip: Infinity && "no docker" }, f)',
  'test("x", { skip: gone ? "no docker" : true }, f)', 'test("x", { skip: true ? "no docker" : false }, f)', 'test("x", { skip: gone || "no docker" }, f)',
  'const o = { timeout: 1 }; test("x", o)', 'test("x", options(), f)', 'it("x", { ...o }, f)', 'suite("x", { ...o }, f)', 'test.concurrent("x", { ...o }, f)',
  'let why = gone && "no docker"; test("x", { skip: why }, f)', 'const why = gone && "no docker"; function g(why) { test("x", { skip: why }, f); }',
  'test("x", (c) => { if (true) c.skip("no docker"); })', 'test("x", (c) => { if (gone) c.skip(why ?? ""); })', 'test("x", (c, d) => { if (gone) d.skip("no docker"); })',
  '(u[name] || a)();', '(a ? b : u[name])();', 'u[name].call(u);', 'u[name].apply(u, []);', 'u[name].bind(u)();', 'u[name]`why`;', 'run.bind(u[name])();', 'run.apply(u[name], []);', 'run.call(u[name]);',
  // Final review of PR #97 (L61): other ways to a run-time name, code in strings, and a local that shadows the context.
  'test("x", (c) => { let g; ({ [name]: g } = c); g(); })', 'let g; [{ [name]: g }] = [u]; g();', 'let g; for ({ [name]: g } of [u]) g();', 'const g = Reflect.get(u, name); g();',
  'eval(code);', 'new Function(code)();', 'import { runInNewContext } from "node:vm";', 'import vm from "vm";', 'const g = Object.getOwnPropertyDescriptor(test, name);',
  'test("x", (c) => { for (const g of Object.values(c)) run(g); })', 'test("x", (c) => { { const c = fake; if (gone) c.skip("no docker"); } })',
  'test("x", (c) => { if (gone) c.skip("no docker"); const { c } = u; })', 'const f = test[mode];', 'run(describe?.[mode]);',
];
// L15: the allowed forms and look-alikes that are not code (comments, longer strings, regex literals).
const FINE: readonly string[] = [
  'test("x", { skip: !v.ok && "claude is not installed" }, f)', "test('x', async (t: TestContext) => { if (err instanceof CliGone) t.skip(err.message); })",
  'test("x", (t) => {\n  if (gone) {\n    t.skip("binary vanished");\n  }\n})', 'test("x", { skip: absent ? "no docker" : false }, f)', 'test("skip list", f)',
  '// test.only("x")', '/* it.skip("x") */', 'const s = "test.only(x)";', "const re = /test\\.only\\(/;", 'test("x", { timeout: 5000 }, f)',
  'test("x", { skip: false }, f)', "assert.ok(re.test(line), line);", 'const n = x++ / 2;', 'const msg = `skip ${count} of ${total}`;',
  'const t = "${test.only}";', 'test("x", { skip: process.env.CI === undefined && "needs CI" }, f)',
  'const skip = gone ? "no claude" : false;\ntest("x", { skip }, f)', 'const body = async (c) => { if (gone) c.skip("no binary"); };\ntest("x", body);',
  'test("x", { "skip": absent && "no docker" }, f)',
  // L44 look-alikes: escapes in ordinary strings, templates and regex literals; indexing a callback parameter or another call's result.
  'const s = "\\u001b[0m skip \\x1b";', 'const re = /\\u0073kip\\[/;', 'const s = `\\u001b${only1}\\n`;', 'test("x", () => { rows.map((r) => r[0]); })',
  'test("x", () => { each(rows, (r) => r[key].length); })', 'const first = list[0];', 'const rows = [a, b].map((r) => r.id);', 'assert.equal(byName[name], 1);',
  // L47: regex literals where a hand-written lexer went wrong; a literal key; a bare-parameter context.
  'function f(s) { return /test.only(/.test(s); }', 'const b = typeof /test.only(/;', 'for (const c of /test.only(/.source) g(c);',
  'switch (s) { case /skip/.source: break; }', 'const o = { in: 1 }; const r = o.in / 2; const q = "skip it" + r / 2;', 'handlers["open"](); list[0]();',
  'test("x", c => { if (gone) c.skip("no binary"); })', 'test("x", async c => { if (gone) { c.skip(String(err)); } })',
  'import test from "node:test"; test("x", { skip: absent && "no docker" }, f)', 'test("x", { skip: absent ? "no docker" : undefined }, f)',
  'const n = "sk" < "ip";', 'function g(c: TestContext) { if (gone) c.skip("no docker"); }', 'function body(c) { if (gone) c.skip("no docker"); }\ntest("x", body);',
  'test("x", { skip: absent && "未対応" }, f)', 'let g; ({ ["a"]: g } = u);', 'const n = { [name]: 1 };', 'x.y = { [name]: 1 };', '({ [name]: 1 }).a + 1;', 'const k = Object.keys(u);', 'run.values(test);',
  'test("x", (c) => { if (gone) c.skip("no docker"); c.test("y", (c) => {}); })', 'const c = 1; test("x", (c) => { if (gone) c.skip("no docker"); })',
];

// Data uses of the words: flagged, and accepted only when each line is a reviewed exception (WORD_EXCEPTIONS).
const NEEDS_EXCEPTION: readonly string[] = [
  'scanTree(root, { skip: ["node_modules/"] })', 'const rows = [{ todo: "a" }, { only: 1 }];', 'assert.equal(summary.skip, 0)',
  'function opts({ skip }) { return skip; }', 'const { skip } = parse(args);\nassert.equal(skip, 2);', 'class A { #skip = 1; }',
];

const scan = (sources: readonly string[], exceptions: (text: string) => readonly string[] = () => []) =>
  findWeakened(sources.map((text) => ({ text, exceptions: exceptions(text) })));

test("the weakened-test scan catches every L14 form and leaves legitimate code alone (L15)", () => {
  const weak = scan(WEAK);
  assert.deepEqual(WEAK.filter((_src, i) => weak[i]?.length === 0), []);
  assert.deepEqual(WEAK.filter((_src, i) => weak[i]?.[0]?.reason === DOES_NOT_PARSE), [], "a case that does not parse proves nothing");
  const fine = scan(FINE);
  assert.deepEqual(FINE.filter((_src, i) => fine[i]?.length !== 0), []);
});

test("a source with a syntax error is a finding, and each result belongs to its own source (L28)", () => {
  assert.deepEqual(scan(["test(((", "const k = 'on\\154y';", "const a = 1;", 'test.only("x", f)']).map((found) => found.map((w) => w.reason)), [[DOES_NOT_PARSE], [DOES_NOT_PARSE], [], ["only outside an allowed form"]]);
  assert.throws(() => scan(["\ufeffconst a = 1;"]), /did not return source 0/, "a source the compiler reads differently is an error, not a clean result");
});

test("a data use of the words passes only as a reviewed exception, line by line (L23)", () => {
  const lines = (src: string): string[] => src.split("\n").map((l) => l.trim());
  assert.deepEqual(scan(NEEDS_EXCEPTION).filter((found) => found.length === 0), []);
  assert.deepEqual(scan(NEEDS_EXCEPTION, lines).filter((found) => found.length > 0), []);
  assert.deepEqual(scan(WEAK, () => ["unrelated line"]).filter((found) => found.length === 0), []);
});
