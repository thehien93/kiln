# Kiln verify image (spec 7.4): the disposable container that installs, prepares and grades one export of a head.
# Same pinned base as the runner image. Adds `make` (the kit Makefile and scripts/verify need it) and the
# helpers below, which are part of this guardrail path and never come from the code being graded.
# No git: the checkout has no .git. No agent CLI: no model key ever enters this image's containers.
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

ARG PNPM_VERSION=10.30.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends make ca-certificates procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --no-fund --no-audit pnpm@${PNPM_VERSION} \
 && npm cache clean --force

RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \
 && mkdir -p /checkout /evidence /opt/kiln \
 && chown 10001:10001 /checkout /evidence \
 && chmod 0700 /evidence
COPY kiln-prepare.mjs kiln-read-evidence.mjs kiln-integrity.mjs kiln-integrity-faults.mjs kiln-walk.mjs kiln-rebuild-guard.mjs /opt/kiln/

USER 10001
WORKDIR /checkout
CMD ["sleep", "infinity"]
