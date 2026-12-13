#!/usr/bin/env bash
# The repo's checks. Exit 0 only when the branch is fit to review.
#
# The gate runs this script with the job's worktree as the working directory.
# Keep it fast, deterministic and non-interactive: no watch modes, no prompts,
# nothing that rewrites files.
set -euo pipefail

# 1. Software-factory self-checks when running inside the software-factory repo.
if [ -f "factory/bin/dashboard" ] && [ -f "factory/bin/run" ] && [ -d "tests" ]; then
  node --test tests/*.test.mjs
  node --check factory/bin/dashboard
  node --check factory/bin/run
  node --check factory/bin/job
  node --check factory/bin/gate
  node --check factory/bin/route
  exit 0
fi

# 2. Generic fallback checks for external repositories without a repo-local .factory/checks.sh.
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git diff --check
fi

if [ -f "package.json" ]; then
  PM="npm"
  if [ -f "pnpm-lock.yaml" ] && command -v pnpm >/dev/null 2>&1; then
    PM="pnpm"
  elif [ -f "yarn.lock" ] && command -v yarn >/dev/null 2>&1; then
    PM="yarn"
  fi
  has_script() {
    node -e 'const s = (JSON.parse(require("fs").readFileSync("package.json","utf8")).scripts || {}); process.exit(s[process.argv[1]] ? 0 : 1)' "$1"
  }
  RAN=0
  for s in lint typecheck build; do
    if has_script "$s"; then
      echo "==> $PM run $s"
      "$PM" run "$s"
      RAN=1
    fi
  done
  if [ "$RAN" -eq 0 ] && has_script test; then
    echo "==> $PM test"
    "$PM" test
    RAN=1
  fi
  exit 0
fi

if [ -f "Cargo.toml" ] && command -v cargo >/dev/null 2>&1; then
  cargo test
  exit 0
fi

if [ -f "go.mod" ] && command -v go >/dev/null 2>&1; then
  go test ./...
  exit 0
fi

if { [ -f "pyproject.toml" ] || [ -f "pytest.ini" ]; } && command -v pytest >/dev/null 2>&1; then
  pytest
  exit 0
fi

echo "checks.sh: no repo-specific checks configured (git diff --check passed)"
