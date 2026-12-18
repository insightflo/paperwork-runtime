#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LOCK_FILE="$SCRIPT_DIR/core-binaries.lock.json"
DEST_ROOT="$ROOT_DIR/.paperwork-core"
BIN_DIR="$DEST_ROOT/bin"
CORE_BIN="$BIN_DIR/paperwork-core"
LINK_ONLY=0

if [ "${1:-}" = "--link-only" ]; then
  LINK_ONLY=1
fi

link_applets() {
  chmod +x "$CORE_BIN"
  local count=0
  while IFS= read -r applet; do
    [ -n "$applet" ] || continue
    ln -sf "paperwork-core" "$BIN_DIR/$applet"
    count=$((count + 1))
  done < <("$CORE_BIN" --list-applets)
  if [ "$count" -lt 25 ]; then
    echo "ERROR: expected at least 25 applets from paperwork-core --list-applets, got $count" >&2
    exit 1
  fi
  echo "Linked $count paperwork-core applets in $BIN_DIR"
}

if [ "$LINK_ONLY" = "1" ]; then
  if [ ! -f "$CORE_BIN" ]; then
    echo "ERROR: --link-only requested but $CORE_BIN does not exist" >&2
    exit 1
  fi
  link_applets
  exit 0
fi

# Optional local developer override pointing to a directory containing a built paperwork-core binary
if [ -n "${PAPERWORK_CORE_BIN_DIR:-}" ]; then
  if [ ! -x "$PAPERWORK_CORE_BIN_DIR/paperwork-core" ]; then
    echo "ERROR: PAPERWORK_CORE_BIN_DIR set to $PAPERWORK_CORE_BIN_DIR but paperwork-core binary is missing" >&2
    exit 1
  fi
  mkdir -p "$BIN_DIR"
  cp -f "$PAPERWORK_CORE_BIN_DIR/paperwork-core" "$CORE_BIN"
  link_applets
  exit 0
fi

OS="$(uname -s)"
ARCH="$(uname -m)"
case "${OS}:${ARCH}" in
  Darwin:arm64|Darwin:aarch64) TARGET="aarch64-apple-darwin" ;;
  Linux:x86_64|Linux:amd64) TARGET="x86_64-unknown-linux-gnu" ;;
  *)
    echo "ERROR: unsupported platform ${OS}/${ARCH} for prebuilt paperwork-core" >&2
    exit 1
    ;;
esac

read -r VERSION RELEASE_REPO ASSET EXPECTED_SHA256 < <(
  node -e '
    const fs = require("node:fs");
    const lock = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const entry = lock.targets[process.argv[2]];
    if (!entry) {
      console.error("Missing lock entry for target " + process.argv[2]);
      process.exit(1);
    }
    console.log([lock.version, lock.releaseRepo, entry.asset, entry.sha256].join(" "));
  ' "$LOCK_FILE" "$TARGET"
)

MARKER_FILE="$DEST_ROOT/.installed.sha256"
if [ -x "$CORE_BIN" ] && [ -f "$MARKER_FILE" ] && [ "$(cat "$MARKER_FILE")" = "${VERSION}:${TARGET}:${EXPECTED_SHA256}" ]; then
  link_applets
  exit 0
fi

URL="https://github.com/${RELEASE_REPO}/releases/download/${VERSION}/${ASSET}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ARCHIVE="$TMP_DIR/$ASSET"

echo "Downloading paperwork-core ${VERSION} (${TARGET}) from ${RELEASE_REPO}..."
curl -fsSL --retry 3 --retry-delay 2 -o "$ARCHIVE" "$URL"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA256="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
else
  ACTUAL_SHA256="$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')"
fi

if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "ERROR: SHA-256 mismatch for ${ASSET}" >&2
  echo "  expected: ${EXPECTED_SHA256}" >&2
  echo "  actual:   ${ACTUAL_SHA256}" >&2
  exit 1
fi

rm -rf "$DEST_ROOT"
mkdir -p "$DEST_ROOT"
tar -C "$DEST_ROOT" -xzf "$ARCHIVE"
printf '%s\n' "${VERSION}:${TARGET}:${EXPECTED_SHA256}" > "$MARKER_FILE"
link_applets
echo "Verified and installed paperwork-core ${VERSION} (${TARGET})"
