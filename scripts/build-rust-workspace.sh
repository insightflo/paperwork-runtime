#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

CARGO_TARGET_DIR="$(bash "$SCRIPT_DIR/resolve-shared-cargo-target.sh")"
export CARGO_TARGET_DIR
RELEASE_DIR="$CARGO_TARGET_DIR/release"

cargo build --release --workspace --locked

case "$(uname -s)" in
  Darwin) CDYLIB_EXT="dylib" ;;
  *) CDYLIB_EXT="so" ;;
esac

# Explicit crate-dir -> release artifact map (no globs).
ARTIFACTS=(
  "artifact-io:paperwork-artifact-io"
  "bot-runtime:paperwork-bot"
  "claude-quota-pty:paperwork-claude-quota-pty"
  "cli-runtime:paperwork-cli-runtime"
  "db-backup:paperwork-db-backup"
  "engine-heartbeat:paperwork-engine-heartbeat"
  "fs-scan:paperwork-fs-scan"
  "heartbeat-core:paperwork-heartbeat-core"
  "kb-core:paperwork-kb-core"
  "mission-core:paperwork-mission-core"
  "ops-control:paperwork-ops-control"
  "paperwork-engine:paperwork-engine"
  "process-supervisor:paperwork-process-supervisor"
  "provider-auth-core:paperwork-provider-auth-core"
  "provider-runtime-core:paperwork-provider-runtime-core"
  "qa-file-owner:paperwork-qa-file-owner"
  "quota-router:paperwork-quota-router"
  "redactor-core:paperwork-redactor-core"
  "run-log:paperwork-run-log"
  "runtime-guard-core:paperwork-runtime-guard-core"
  "schedule-core:paperwork-schedule-core"
  "settler:paperwork-settler"
  "tool-hygiene-core:paperwork-tool-hygiene-core"
  "verdict-core:paperwork-verdict-core"
  "workflow-core:paperwork-workflow-core"
)

for entry in "${ARTIFACTS[@]}"; do
  IFS=':' read -r crate_dir artifact <<< "$entry"
  src="$CARGO_TARGET_DIR/release/$artifact"
  if [ ! -f "$src" ]; then
    echo "ERROR: expected release artifact missing: $src" >&2
    exit 1
  fi
  dest_dir="$ROOT_DIR/crates/$crate_dir/target/release"
  mkdir -p "$dest_dir"
  tmp_dest="$dest_dir/.${artifact}.tmp.$$"
  cp -f "$src" "$tmp_dest"
  mv -f "$tmp_dest" "$dest_dir/$artifact"
done

echo "Staged ${#ARTIFACTS[@]} Rust workspace release artifacts from $RELEASE_DIR"
