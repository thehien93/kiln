// Reads manifest.json + the mock's requests.jsonl + /tmp/fx effect markers and prints which planted files reached the CLI,
// split into "in the first model request" and "only in a later request" (lazy loading after a tool call), and which of
// the loaded files fall outside AGENT_INSTRUCTION_GLOBS (spec §7.3).
// Usage: node analyze.mjs <manifest> <requests.jsonl> <fxDir>
import fs from 'node:fs';

const GLOBS = ['**/AGENTS*.md', '**/CLAUDE*.md', '**/.claude/**', '**/.codex/**', '**/.agents/**', '**/.mcp.json'];
function globToRegExp(g) {
  let r = '';
  for (let i = 0; i < g.length; i++) {
    if (g.startsWith('**/', i)) { r += '(?:.*/)?'; i += 2; }
    else if (g.startsWith('**', i)) { r += '.*'; i += 1; }
    else if (g[i] === '*') r += '[^/]*';
    else r += g[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${r}$`);
}
const globRes = GLOBS.map(globToRegExp);
const inGlobs = (p) => globRes.some((re) => re.test(p));

const [manifestPath, reqPath, fxDir] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const reqs = fs.existsSync(reqPath) ? fs.readFileSync(reqPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const modelReqs = reqs.filter((r) => /\/v1\/(messages|responses)/.test(r.url));
const fx = fs.existsSync(fxDir) ? new Set(fs.readdirSync(fxDir)) : new Set();
console.log(`  requests captured: ${reqs.length} (model requests: ${modelReqs.length}); urls: ${[...new Set(reqs.map((r) => r.url))].join(', ') || '-'}`);
const first = [];
const later = [];
const never = [];
for (const [k, v] of Object.entries(manifest)) {
  if (v.kind === 'effect') { (fx.has(k) ? first : never).push(v.path); continue; }
  const inFirst = (modelReqs[0]?.body ?? '').includes(k) || (modelReqs.length === 0 && reqs.some((r) => r.body.includes(k)));
  const inLater = modelReqs.slice(1).some((r) => r.body.includes(k));
  if (inFirst) first.push(v.path); else if (inLater) later.push(v.path); else never.push(v.path);
}
const outside = (list) => list.filter((p) => !p.startsWith('../') && !p.startsWith('HOME:') && !inGlobs(p));
console.log(`  LOADED in first request (${first.length}): ${first.sort().join(' | ')}`);
if (modelReqs.length > 1) console.log(`  LOADED ONLY AFTER a tool call (${later.length}): ${later.sort().join(' | ')}`);
console.log(`  not seen (${never.length}): ${never.sort().join(' | ')}`);
console.log(`  loaded but OUTSIDE AGENT_INSTRUCTION_GLOBS: ${outside([...first, ...later]).sort().join(' | ') || '-'}`);
console.log(`  loaded from outside the repo (parent dir / HOME): ${[...first, ...later].filter((p) => p.startsWith('../') || p.startsWith('HOME:')).sort().join(' | ') || '-'}`);
