#!/usr/bin/env bash
set -euo pipefail

# Preserve explicit user/CI CARGO_TARGET_DIR override unchanged.
if [ -n "${CARGO_TARGET_DIR:-}" ]; then
  printf '%s\n' "$CARGO_TARGET_DIR"
  exit 0
fi

# Resolve the shared git common dir so standard clones and linked git worktrees
# both share <main-repo>/target instead of duplicating target/ per worktree.
COMMON_GIT_DIR=""
if COMMON_GIT_DIR="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" && [ -n "$COMMON_GIT_DIR" ]; then
  :
elif RAW_GIT_DIR="$(git rev-parse --git-common-dir 2>/dev/null)" && [ -n "$RAW_GIT_DIR" ]; then
  COMMON_GIT_DIR="$(cd "$RAW_GIT_DIR" && pwd -P)"
fi

if [ -n "$COMMON_GIT_DIR" ]; then
  printf '%s/target\n' "$(dirname "$COMMON_GIT_DIR")"
  exit 0
fi

# Fallback when executed outside a git checkout (e.g. extracted archive).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
printf '%s/target\n' "$(cd "$SCRIPT_DIR/.." && pwd -P)"
