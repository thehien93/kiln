# Kiln kit Makefile. Always run it as `make -f Makefile ...`: GNUmakefile and makefile would take precedence. Works with GNU Make 3.81 and later: no .ONESHELL, no $(file ...), no ::=.
# This file is a guardrail path: the engine reads it from the base branch. Set each command below to
# the project's own command; a command left empty fails with a message instead of passing.
# PORT and DATABASE_URL, when the workspace manager sets them, reach the commands through the environment.
# Make expands $(...) and $x in a command: write $$PORT to give the shell $PORT.

INSTALL_CMD     :=
GENERATE_CMD    :=
START_CMD       :=
HEALTHCHECK_CMD :=
STOP_CMD        :=
TEST_CMD        :=

define unconfigured
echo "kiln: make $(1) is not configured: set $(2) in the Makefile (see docs/runbooks/verify.md)" >&2; exit 1
endef

.PHONY: setup setup-install setup-generate start healthcheck test verify stop

# Two recipe lines, not prerequisites: the order holds under make -j and a failure of the first stops the second.
setup:
	$(MAKE) -f Makefile setup-install
	$(MAKE) -f Makefile setup-generate

# Dependencies only, from the lockfile, without lifecycle scripts (spec 7.4).
setup-install:
	$(if $(strip $(INSTALL_CMD)),$(INSTALL_CMD),$(call unconfigured,setup-install,INSTALL_CMD))

# Codegen and migrations. Runs at verify time when the checkout is read-only: write only to writable_paths.
# A project with nothing to generate sets GENERATE_CMD = true on purpose.
setup-generate:
	$(if $(strip $(GENERATE_CMD)),$(GENERATE_CMD),$(call unconfigured,setup-generate,GENERATE_CMD))

start:
	$(if $(strip $(START_CMD)),$(START_CMD),$(call unconfigured,start,START_CMD))

# Only called after start, never while the workspace is being prepared.
healthcheck:
	$(if $(strip $(HEALTHCHECK_CMD)),$(HEALTHCHECK_CMD),$(call unconfigured,healthcheck,HEALTHCHECK_CMD))

test:
	$(if $(strip $(TEST_CMD)),$(TEST_CMD),$(call unconfigured,test,TEST_CMD))

verify:
	./scripts/verify

stop:
	$(if $(strip $(STOP_CMD)),$(STOP_CMD),$(call unconfigured,stop,STOP_CMD))
