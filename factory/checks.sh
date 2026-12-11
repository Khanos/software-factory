#!/usr/bin/env bash
# The repo's checks. Exit 0 only when the branch is fit to review.
#
# The gate runs this script from the main checkout with the job's worktree as
# the working directory. Keep it fast, deterministic and non-interactive: no
# watch modes, no prompts, nothing that rewrites files.
set -euo pipefail

node --test tests/*.test.mjs
node --check factory/bin/dashboard
node --check factory/bin/run
node --check factory/bin/job
node --check factory/bin/gate
node --check factory/bin/route
