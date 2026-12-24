import type { KnownImage } from "./lockfiles.ts";

/**
 * Every image definition of the repo, with the exact list of its RUN instructions (normalised). A new image, or any change to a RUN line,
 * is a change to this file, reviewed on purpose: the check is an allow-list, so no tool or spelling gets through unseen.
 */
export const KNOWN_IMAGES: Record<string, KnownImage> = {
  "kit/images/eval/Dockerfile": {
    scripts: ["@anthropic-ai/claude-code"],
    runs: [
      "apt-get update && apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 ca-certificates=20250419~deb12u2 procps=2:4.0.2-3 && rm -rf /var/lib/apt/lists/*",
      "set -eu; cd /opt/kiln-npm; npm ci --ignore-scripts --no-fund --no-audit; npm rebuild @anthropic-ai/claude-code --no-fund --no-audit; ln -s /opt/kiln-npm/node_modules/.bin/claude /usr/local/bin/claude; ln -s /opt/kiln-npm/node_modules/.bin/playwright-mcp /usr/local/bin/playwright-mcp; test \"$(claude --version)\" = \"${CLAUDE_VERSION} (Claude Code)\"; node /opt/kiln-npm/node_modules/playwright-core/cli.js install --with-deps chromium; rm -rf /tmp/* /var/lib/apt/lists/* \"$HOME/.npm\"; chmod -R a+rX /opt/pw-browsers /opt/kiln-npm",
      "printf '[safe]\\n\\tdirectory = /mirror.git\\n' > /etc/gitconfig",
      "useradd --create-home --uid 10001 --shell /bin/bash kiln && mkdir -p /work /opt/kiln && chown 10001:10001 /work",
      "chmod 0755 /opt/kiln/api-key-helper",
    ],
  },
  "kit/images/runner/Dockerfile": {
    scripts: ["@anthropic-ai/claude-code"],
    runs: [
      "apt-get update && apt-get install -y --no-install-recommends git ca-certificates procps make=4.3-4.1 && rm -rf /var/lib/apt/lists/*",
      "set -eu; cd /opt/kiln-npm; npm ci --ignore-scripts --no-fund --no-audit; npm rebuild @anthropic-ai/claude-code --no-fund --no-audit; ln -s /opt/kiln-npm/node_modules/.bin/claude /usr/local/bin/claude; ln -s /opt/kiln-npm/node_modules/.bin/codex /usr/local/bin/codex; ln -s /opt/kiln-npm/node_modules/.bin/pnpm /usr/local/bin/pnpm; ln -s /opt/kiln-npm/node_modules/.bin/pnpx /usr/local/bin/pnpx; test \"$(claude --version)\" = \"${CLAUDE_VERSION} (Claude Code)\"; codex --version >/dev/null; pnpm --version >/dev/null; rm -rf /tmp/* \"$HOME/.npm\"; chmod -R a+rX /opt/kiln-npm",
      "printf '[safe]\\n\\tdirectory = /mirror.git\\n' > /etc/gitconfig",
      "useradd --create-home --uid 10001 --shell /bin/bash kiln && mkdir -p /work /opt/kiln && chown 10001:10001 /work",
    ],
  },
  "kit/images/verify/Dockerfile": {
    scripts: [],
    runs: [
      "apt-get update && apt-get install -y --no-install-recommends make ca-certificates procps && rm -rf /var/lib/apt/lists/*",
      "set -eu; cd /opt/kiln-npm; npm ci --ignore-scripts --no-fund --no-audit; ln -s /opt/kiln-npm/node_modules/.bin/pnpm /usr/local/bin/pnpm; ln -s /opt/kiln-npm/node_modules/.bin/pnpx /usr/local/bin/pnpx; rm -rf /tmp/* \"$HOME/.npm\"; chmod -R a+rX /opt/kiln-npm",
      "useradd --create-home --uid 10001 --shell /bin/bash kiln && mkdir -p /checkout /evidence /opt/kiln && chown 10001:10001 /checkout /evidence && chmod 0700 /evidence",
    ],
  },
  "docs/spikes/container/Dockerfile": {
    exception: "a record of an experiment (docs/spikes/container), never built by the engine or by CI (a test checks that nothing in engine/, kit/ or .github/ refers to it)",
    runs: [
      "apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl procps iproute2 && rm -rf /var/lib/apt/lists/* && npm install -g --no-fund --no-audit @anthropic-ai/claude-code@${CLAUDE_VERSION} @openai/codex@${CODEX_VERSION} pnpm@10 && printf '[safe]\\n\\tdirectory = /mirror.git\\n' > /etc/gitconfig && useradd -m -u 1001 -s /bin/bash kiln && mkdir -p /work && chown kiln /work",
    ],
  },
};

