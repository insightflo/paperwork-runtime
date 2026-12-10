#!/bin/sh
# Download the prebuilt Paperwork personal endpoint bot, verify its SHA-256,
# install it, and optionally run the one-command pairing setup.
set -eu
set -f

usage() {
  cat <<'EOF'
Usage: install-paperwork-bot.sh [options]

Download and install the prebuilt paperwork-bot binary.

Options:
  --server URL       Paperwork server URL (env: PAPERWORK_SERVER_URL)
  --name NAME        Endpoint display name (env: PAPERWORK_BOT_NAME)
  --folder PATH      Allowed folder, repeatable; optional :ro or :rw suffix
                     (env fallback for one folder: PAPERWORK_BOT_FOLDER)
  --code CODE        Six-character pairing code (env: PAPERWORK_PAIR_CODE)
  --pair-code CODE   Legacy alias for --code
  --version TAG      Download release TAG instead of the latest release
  --base-url URL     Release download base URL (env: PAPERWORK_BOT_BASE_URL)
  --bin-dir DIR      Installation directory (default: $HOME/.local/bin)
  --no-service       Pass --no-service to paperwork-bot setup
  --no-load          Write but do not load/register the OS service
  -h, --help         Show this help
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

need_value() {
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then
    echo "error: $1 requires a value" >&2
    exit 2
  fi
}

add_folder() {
  if [ -z "$FOLDERS" ]; then
    FOLDERS=$1
  else
    FOLDERS="$FOLDERS
$1"
  fi
}

main() {
SERVER_URL=${PAPERWORK_SERVER_URL:-}
BOT_NAME=${PAPERWORK_BOT_NAME:-}
PAIR_CODE=${PAPERWORK_PAIR_CODE:-}
VERSION=${PAPERWORK_BOT_VERSION:-}
BASE_URL=${PAPERWORK_BOT_BASE_URL:-}
BIN_DIR=${PAPERWORK_BOT_BIN_DIR:-}
FOLDERS=${PAPERWORK_BOT_FOLDER:-}
NO_SERVICE=0
NO_LOAD=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --server) need_value "$@"; SERVER_URL=$2; shift 2 ;;
    --name) need_value "$@"; BOT_NAME=$2; shift 2 ;;
    --folder) need_value "$@"; add_folder "$2"; shift 2 ;;
    --code|--pair-code) need_value "$@"; PAIR_CODE=$2; shift 2 ;;
    --version) need_value "$@"; VERSION=$2; shift 2 ;;
    --base-url) need_value "$@"; BASE_URL=$2; shift 2 ;;
    --bin-dir) need_value "$@"; BIN_DIR=$2; shift 2 ;;
    --no-service) NO_SERVICE=1; shift ;;
    --no-load) NO_LOAD=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -z "$BIN_DIR" ]; then
  [ -n "${HOME:-}" ] || die "HOME is unset; pass --bin-dir"
  BIN_DIR=$HOME/.local/bin
fi

UNAME_S=$(uname -s)
UNAME_M=$(uname -m)
case "$UNAME_S" in
  Darwin) OS_PART=apple-darwin ;;
  Linux) OS_PART=unknown-linux-gnu ;;
  *) die "unsupported operating system: $UNAME_S" ;;
esac
case "$UNAME_M" in
  arm64|aarch64)
    if [ "$UNAME_S" = Linux ]; then die "unsupported target: Linux ARM64 prebuilt binary is not published yet"; fi
    ARCH_PART=aarch64 ;;
  x86_64|amd64) ARCH_PART=x86_64 ;;
  *) die "unsupported architecture: $UNAME_M" ;;
esac
TARGET="$ARCH_PART-$OS_PART"
ARCHIVE="paperwork-bot-$TARGET.tar.gz"

if [ -z "$BASE_URL" ]; then
  if [ -n "$VERSION" ]; then
    BASE_URL="https://github.com/insightflo/paperwork-runtime/releases/download/$VERSION"
  else
    BASE_URL="https://github.com/insightflo/paperwork-runtime/releases/latest/download"
  fi
fi
while [ "${BASE_URL%/}" != "$BASE_URL" ]; do
  BASE_URL=${BASE_URL%/}
done
case "$BASE_URL" in
  https://*|file://*|http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost|http://localhost:*|http://localhost/*) ;;
  *) die "base url must use https:// (or file://, http://127.0.0.1, or http://localhost for local dev)" ;;
esac

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/paperwork-bot-install.XXXXXX")
cleanup() {
  if [ -n "${TMP_BIN:-}" ] && [ -e "$TMP_BIN" ]; then
    rm -f "$TMP_BIN"
  fi
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup 0
trap 'exit 129' 1
trap 'exit 130' 2
trap 'exit 143' 15

echo "==> downloading $ARCHIVE"
curl -fsSL "$BASE_URL/$ARCHIVE" -o "$TMP_DIR/$ARCHIVE" || die "download failed for $ARCHIVE"
curl -fsSL "$BASE_URL/SHA256SUMS.txt" -o "$TMP_DIR/SHA256SUMS.txt" || die "SHA256SUMS.txt is required but could not be downloaded"

EXPECTED=$(awk -v name="$ARCHIVE" '$2 == name || $2 == "*" name { print $1; exit }' "$TMP_DIR/SHA256SUMS.txt")
[ -n "$EXPECTED" ] || die "SHA256SUMS.txt has no entry for $ARCHIVE"
[ "${#EXPECTED}" -eq 64 ] || die "checksum entry for $ARCHIVE is not SHA-256"
case "$EXPECTED" in
  *[!0-9a-fA-F]*) die "checksum entry for $ARCHIVE is not hexadecimal" ;;
esac

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL=$(sha256sum "$TMP_DIR/$ARCHIVE" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL=$(shasum -a 256 "$TMP_DIR/$ARCHIVE" | awk '{print $1}')
else
  die "neither sha256sum nor shasum is available; cannot verify download"
fi
[ "$ACTUAL" = "$EXPECTED" ] || die "SHA-256 mismatch for $ARCHIVE; refusing to extract"

mkdir "$TMP_DIR/extract"
tar -xzf "$TMP_DIR/$ARCHIVE" -C "$TMP_DIR/extract" || die "could not extract verified archive"
[ -f "$TMP_DIR/extract/paperwork-bot" ] || die "verified archive does not contain paperwork-bot"

mkdir -p "$BIN_DIR" || die "cannot create install directory $BIN_DIR"
TMP_BIN="$BIN_DIR/.paperwork-bot.tmp.$$"
cp "$TMP_DIR/extract/paperwork-bot" "$TMP_BIN" || die "cannot stage paperwork-bot into $BIN_DIR"
chmod 0755 "$TMP_BIN" || die "cannot make staged paperwork-bot executable"
mv -f "$TMP_BIN" "$BIN_DIR/paperwork-bot" || die "cannot install paperwork-bot into $BIN_DIR"
echo "==> installed $BIN_DIR/paperwork-bot"

print_quoted() {
  printf "'"
  printf '%s' "$1" | sed "s/'/'\"'\"'/g"
  printf "'"
}

print_next_step() {
  printf 'Next step:\n  '
  print_quoted "$BIN_DIR/paperwork-bot"
  printf ' setup --server '
  if [ -n "$SERVER_URL" ]; then print_quoted "$SERVER_URL"; else printf '<paperwork-server-url>'; fi
  printf ' --code '
  if [ -n "$PAIR_CODE" ]; then print_quoted "$PAIR_CODE"; else printf '<6-character-pairing-code>'; fi
  if [ -n "$BOT_NAME" ]; then printf ' --name '; print_quoted "$BOT_NAME"; fi
  if [ -n "$FOLDERS" ]; then
    OLD_IFS=$IFS
    NL='
'
    IFS=$NL
    for folder in $FOLDERS; do
      if [ -n "$folder" ]; then printf ' --folder '; print_quoted "$folder"; fi
    done
    IFS=$OLD_IFS
  fi
  if [ "$NO_SERVICE" -eq 1 ]; then printf ' --no-service'; fi
  if [ "$NO_LOAD" -eq 1 ]; then printf ' --no-load'; fi
  printf '\n'
}

if [ -n "$SERVER_URL" ] && [ -n "$PAIR_CODE" ]; then
  set -- setup --server "$SERVER_URL" --code "$PAIR_CODE"
  if [ -n "$BOT_NAME" ]; then set -- "$@" --name "$BOT_NAME"; fi
  OLD_IFS=$IFS
  NL='
'
  IFS=$NL
  for folder in $FOLDERS; do
    if [ -n "$folder" ]; then set -- "$@" --folder "$folder"; fi
  done
  IFS=$OLD_IFS
  if [ "$NO_SERVICE" -eq 1 ]; then set -- "$@" --no-service; fi
  if [ "$NO_LOAD" -eq 1 ]; then set -- "$@" --no-load; fi
  echo "==> pairing and configuring endpoint"
  "$BIN_DIR/paperwork-bot" "$@"
else
  print_next_step
fi
}
main "$@"
