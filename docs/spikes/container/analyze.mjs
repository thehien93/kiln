// Reads manifest.json + the mock's requests.jsonl + /tmp/fx effect markers and prints which planted files reached the CLI.
// Usage: node analyze.mjs <manifest> <requests.jsonl> <fxDir>
import fs from 'node:fs';

const [manifestPath, reqPath, fxDir] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const reqs = fs.existsSync(reqPath) ? fs.readFileSync(reqPath, 'utf8').split('\n').filter(Boolean) : [];
const all = reqs.join('\n');
const fx = fs.existsSync(fxDir) ? new Set(fs.readdirSync(fxDir)) : new Set();
console.log(`  requests captured: ${reqs.length}; urls: ${[...new Set(reqs.map((r) => JSON.parse(r).url))].join(', ') || '-'}`);
const loaded = [];
const notLoaded = [];
for (const [k, v] of Object.entries(manifest)) {
  const hit = v.kind === 'effect' ? fx.has(k) : all.includes(k);
  (hit ? loaded : notLoaded).push(v.path);
}
console.log(`  LOADED (${loaded.length}): ${loaded.sort().join(' | ')}`);
console.log(`  not loaded (${notLoaded.length}): ${notLoaded.sort().join(' | ')}`);
