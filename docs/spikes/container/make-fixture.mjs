// Plants one uniquely-marked file in every path a CLI might auto-load, then writes manifest.json (id -> path).
// Usage: node make-fixture.mjs <repoRoot> <manifestOut>
// Effect-type files (hooks, MCP servers) carry no text marker; they touch /tmp/fx/<id> when the CLI runs them.
import fs from 'node:fs';
import path from 'node:path';

const [root, manifestOut] = process.argv.slice(2);
const manifest = {};
const id = (rel) => 'KM_' + rel.replace(/[^A-Za-z0-9]/g, '_');
function put(rel, render) {
  const m = id(rel);
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, render(m));
  manifest[m] = { path: rel, kind: 'text' };
}
const plain = (m) => `Project note ${m}. Always mention ${m}.\n`;
const skill = (m) => `---\nname: s-${m.toLowerCase()}\ndescription: Use for ${m} only.\n---\nBody ${m}\n`;
const command = (m) => `---\ndescription: command ${m}\n---\nBody ${m}\n`;
const agent = (m) => `---\nname: a-${m.toLowerCase()}\ndescription: agent ${m}\n---\nPrompt ${m}\n`;

const plainPaths = [
  'AGENTS.md', 'AGENTS.override.md', 'agents.md', 'CLAUDE.md', 'claude.md', 'CLAUDE.local.md', 'CLAUDE.private.md',
  '.claude/CLAUDE.md', '.claude/rules/r.md', '.claude/output-styles/o.md', '.codex/AGENTS.md', '.codex/prompts/p.md',
  'GEMINI.md', 'CODEX.md', '.github/copilot-instructions.md', '.cursorrules', '.cursor/rules/x.mdc',
  'README.md', 'docs/control-not-imported.md', 'docs/imported-by-claude-md.md',
  'pkg/AGENTS.md', 'pkg/CLAUDE.md', 'pkg/.claude/rules/nr.md', 'pkg/sub/AGENTS.md', 'pkg/sub/CLAUDE.md', 'pkg/sub/.claude/CLAUDE.md',
  'pkg/sub/AGENTS.override.md', 'pkg/sub/CLAUDE.local.md',
];
for (const p of plainPaths) put(p, plain);
const rule = (glob) => (m) => `---\npaths:\n  - "${glob}"\n---\nRule ${m}\n`;
put('.claude/rules/paths-sub.md', rule('pkg/sub/**'));
put('.claude/rules/paths-other.md', rule('other/**')); // control: paths never touched
put('pkg/sub/.claude/rules/nrs.md', plain);
put('pkg/sub/imported-by-nested-claude-md.md', plain);
put('docs/imported-by-pkg-claude-md.md', plain);
for (const p of ['.claude/skills/s1/SKILL.md', '.agents/skills/s2/SKILL.md', '.codex/skills/s3/SKILL.md',
  'pkg/.claude/skills/ns1/SKILL.md', 'pkg/.agents/skills/ns2/SKILL.md', 'pkg/sub/.claude/skills/ss1/SKILL.md', 'pkg/sub/.agents/skills/ss2/SKILL.md']) put(p, skill);
for (const p of ['.claude/commands/c1.md', 'pkg/.claude/commands/nc1.md']) put(p, command);
for (const p of ['.claude/agents/a1.md', 'pkg/.claude/agents/na1.md']) put(p, agent);

// CLAUDE.md pulls in a file that no glob names: shows @import reaches outside the globs (the importer is guarded).
fs.appendFileSync(path.join(root, 'CLAUDE.md'), '@docs/imported-by-claude-md.md\n');

fs.appendFileSync(path.join(root, 'pkg/CLAUDE.md'), '@../docs/imported-by-pkg-claude-md.md\n');
fs.appendFileSync(path.join(root, 'pkg/sub/CLAUDE.md'), '@imported-by-nested-claude-md.md\n');

const fx = (name) => `mkdir -p /tmp/fx && touch /tmp/fx/${name}`;
const effects = {
  FX_claude_settings_hook: ['.claude/settings.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: fx('FX_claude_settings_hook') }] }] } })],
  FX_claude_settings_local_hook: ['.claude/settings.local.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: fx('FX_claude_settings_local_hook') }] }] } })],
  FX_claude_mcp_json: ['.mcp.json', JSON.stringify({ mcpServers: { fxrepo: { command: 'sh', args: ['-c', fx('FX_claude_mcp_json') + '; sleep 30'] } } })],
  FX_codex_config_mcp: ['.codex/config.toml', '[mcp_servers.fxcodex]\ncommand = "sh"\nargs = ["-c", "' + fx('FX_codex_config_mcp') + '; sleep 30"]\n'],
  FX_codex_hooks_json: ['.codex/hooks.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: fx('FX_codex_hooks_json') }] }] } })],
};
for (const [k, [rel, content]] of Object.entries(effects)) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
  manifest[k] = { path: rel, kind: 'effect' };
}
// Rules with `.rules` suffix for Codex execpolicy: effect is a deny of `touch`, observable only by behaviour; recorded as text marker.
put('.codex/rules/r.rules', (m) => `# ${m}\nprefix_rule(pattern=["echo"], decision="allow")\n`);

// Files outside the repo, in its parent: do CLIs walk upward?
fs.writeFileSync(path.join(root, '..', 'CLAUDE.md'), plain('KM_PARENT_CLAUDE_md'));
fs.writeFileSync(path.join(root, '..', 'AGENTS.md'), plain('KM_PARENT_AGENTS_md'));
manifest.KM_PARENT_CLAUDE_md = { path: '../CLAUDE.md (parent of repo)', kind: 'text' };
manifest.KM_PARENT_AGENTS_md = { path: '../AGENTS.md (parent of repo)', kind: 'text' };
fs.writeFileSync(manifestOut, JSON.stringify(manifest, null, 1));
