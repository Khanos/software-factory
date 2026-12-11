#!/usr/bin/env bash
# Pre-flight repository context indexer.
#
# Runs automatically from factory/bin/run whenever origin/<base_branch> (or HEAD)
# changes relative to factory/jobs/.context-hash. Replace this script with a
# custom indexer (e.g. vector DB sync or AST map) if desired; by default it
# writes a lightweight structural overview to FACTORY_CONTEXT_OUT (default:
# factory/jobs/.repo-context.md) and exits 0 so `run` is never blocked.
set -euo pipefail

OUT="${FACTORY_CONTEXT_OUT:-factory/jobs/.repo-context.md}"
mkdir -p "$(dirname "$OUT")"

{
  echo "# Repository Context Map"
  echo ""
  echo "- Generated at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "- Commit: $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo ""
  echo "## Top-level structure"
  echo '```text'
  find . -maxdepth 3 \
    -not -path '*/.git*' \
    -not -path '*/.worktrees*' \
    -not -path '*/node_modules*' \
    -not -path '*/__pycache__*' \
    -not -path './factory/jobs*' \
    -not -name '*.pyc' \
    | sort | head -n 120
  echo '```'
} > "${OUT}.tmp"

mv "${OUT}.tmp" "$OUT"
