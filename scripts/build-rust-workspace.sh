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

# Explicit crate-dir -> release artifact map (no globs), plus optional Wave 4A
# transition compat hardlink alias (`paperclip-*` -> `paperwork-*`) so A1
# systemd drop-ins and legacy callers execute the fresh binary seamlessly.
ARTIFACTS=(
  "artifact-io:paperwork-artifact-io:paperclip-artifact-io"
  "bot-runtime:paperwork-bot:"
  "claude-quota-pty:paperwork-claude-quota-pty:paperclip-claude-quota-pty"
  "cli-runtime:paperwork-cli-runtime:paperclip-cli-runtime"
  "db-backup:paperwork-db-backup:paperclip-db-backup"
  "engine-heartbeat:paperwork-engine-heartbeat:"
  "fs-scan:paperwork-fs-scan:paperclip-fs-scan"
  "heartbeat-core:paperwork-heartbeat-core:paperclip-heartbeat-core"
  "kb-core:paperwork-kb-core:paperclip-kb-core"
  "mission-core:paperwork-mission-core:paperclip-mission-core"
  "ops-control:paperwork-ops-control:paperclip-ops-control"
  "paperwork-engine:paperwork-engine:"
  "process-supervisor:paperwork-process-supervisor:paperclip-process-supervisor"
  "provider-auth-core:paperwork-provider-auth-core:paperclip-provider-auth-core"
  "provider-runtime-core:paperwork-provider-runtime-core:paperclip-provider-runtime-core"
  "qa-file-owner:paperwork-qa-file-owner:paperclip-qa-file-owner"
  "quota-router:paperwork-quota-router:paperclip-quota-router"
  "redactor-core:paperwork-redactor-core:paperclip-redactor-core"
  "run-log:paperwork-run-log:paperclip-run-log"
  "runtime-guard-core:paperwork-runtime-guard-core:paperclip-runtime-guard-core"
  "schedule-core:paperwork-schedule-core:paperclip-schedule-core"
  "settler:paperwork-settler:paperclip-settler"
  "tool-hygiene-core:paperwork-tool-hygiene-core:paperclip-tool-hygiene-core"
  "verdict-core:paperwork-verdict-core:paperclip-verdict-core"
  "workflow-core:paperwork-workflow-core:paperclip-workflow-core"
)

hardlink_count=0
for entry in "${ARTIFACTS[@]}"; do
  IFS=':' read -r crate_dir artifact legacy <<< "$entry"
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
  if [ -n "$legacy" ]; then
    tmp_legacy="$dest_dir/.${legacy}.tmp.$$"
    ln -f "$dest_dir/$artifact" "$tmp_legacy"
    mv -f "$tmp_legacy" "$dest_dir/$legacy"
    hardlink_count=$((hardlink_count + 1))
  fi
done

echo "Staged ${#ARTIFACTS[@]} Rust workspace release artifacts (+${hardlink_count} compat hardlinks) from $RELEASE_DIR"
