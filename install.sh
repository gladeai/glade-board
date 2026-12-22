#!/bin/sh
# Self-contained installer for glade-board (macOS arm64/x64 & Linux x64).
# Downloads a SHA-256 verified GitHub Release archive containing the native
# `glade-board` binary and its bundled Node.js 24 LTS runtime — no system
# Node.js or npm required.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/gladeai/glade-board/main/install.sh | sh
#
# Optional environment overrides:
#   GLADE_BOARD_VERSION          Pin a strict semver release (e.g. 0.5.0)
#   GLADE_BOARD_HOME             Managed install root (default: ~/.local/share/glade-board)
#   GLADE_BOARD_BIN_DIR          Launcher directory (default: ~/.local/bin)
#   GLADE_BOARD_RELEASE_BASE_URL Override release base URL (supports file:// for testing)
#   GLADE_BOARD_REPO             GitHub repo slug (default: gladeai/glade-board)

set -eu

REPO="${GLADE_BOARD_REPO:-gladeai/glade-board}"
DEFAULT_BASE_URL="https://github.com/${REPO}/releases/download"
BASE_URL="${GLADE_BOARD_RELEASE_BASE_URL:-$DEFAULT_BASE_URL}"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
ROOT_DIR="${GLADE_BOARD_HOME:-$DATA_HOME/glade-board}"
BIN_DIR="${GLADE_BOARD_BIN_DIR:-$HOME/.local/bin}"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
TARGETS_TOML="${AGENT_DELEGATION_CONFIG:-$CONFIG_HOME/agent-delegation/targets.toml}"

log() {
  printf '[glade-board] %s\n' "$1"
}

fail() {
  printf '[glade-board] error: %s\n' "$1" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "Required command not found: $1"
}

is_strict_semver() {
  case "$1" in
    *[!0-9.]*|""|.*|*.) return 1 ;;
  esac
  awk -v v="$1" 'BEGIN { exit (v ~ /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/ ? 0 : 1) }'
}

detect_platform() {
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Darwin) os_key="darwin" ;;
    Linux)  os_key="linux" ;;
    *)      fail "Unsupported operating system: $os (use install.ps1 on Windows)" ;;
  esac

  case "$arch" in
    arm64|aarch64) arch_key="arm64" ;;
    x86_64|amd64)  arch_key="x64" ;;
    *)             fail "Unsupported CPU architecture: $arch" ;;
  esac

  platform="${os_key}-${arch_key}"
  case "$platform" in
    darwin-arm64|darwin-x64|linux-x64)
      printf '%s\n' "$platform"
      ;;
    *)
      fail "No prebuilt glade-board release archive is published for ${platform}."
      ;;
  esac
}

fetch_to_file() {
  url="$1"
  dest="$2"
  case "$url" in
    file://*)
      src="${url#file://}"
      cp "$src" "$dest" || fail "Failed to copy $src"
      ;;
    *)
      if command -v curl >/dev/null 2>&1; then
        curl -fsSL "$url" -o "$dest" || fail "Failed to download $url"
      elif command -v wget >/dev/null 2>&1; then
        wget -qO "$dest" "$url" || fail "Failed to download $url"
      else
        fail "Neither curl nor wget is installed"
      fi
      ;;
  esac
}

sha256_file() {
  file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    fail "No SHA-256 verification tool found (need shasum, sha256sum, or openssl)"
  fi
}

extract_semver_from_text() {
  awk '
    {
      if (match($0, /"(tag_name|tagName|version)"[[:space:]]*:[[:space:]]*"v?([0-9]+\.[0-9]+\.[0-9]+)"/)) {
        s = substr($0, RSTART, RLENGTH)
        sub(/^.*:[[:space:]]*"v?/, "", s)
        sub(/"$/, "", s)
        print s
        exit
      }
      if (match($0, /^v?([0-9]+\.[0-9]+\.[0-9]+)$/)) {
        s = substr($0, RSTART, RLENGTH)
        sub(/^v/, "", s)
        print s
        exit
      }
    }
  ' "$1"
}

resolve_version() {
  if [ -n "${GLADE_BOARD_VERSION:-}" ]; then
    ver="${GLADE_BOARD_VERSION#v}"
    is_strict_semver "$ver" || fail "Invalid GLADE_BOARD_VERSION '${GLADE_BOARD_VERSION}': expected strict major.minor.patch (e.g. 0.5.0)"
    printf '%s\n' "$ver"
    return
  fi

  base_trimmed="${BASE_URL%/}"
  if [ "$base_trimmed" != "$DEFAULT_BASE_URL" ]; then
    for meta in latest.json LATEST; do
      meta_file="$TMP_DIR/$meta"
      if fetch_to_file "${base_trimmed}/${meta}" "$meta_file" 2>/dev/null; then
        ver="$(extract_semver_from_text "$meta_file" || true)"
        if [ -n "$ver" ] && is_strict_semver "$ver"; then
          printf '%s\n' "$ver"
          return
        fi
      fi
    done
    fail "Could not resolve latest version from ${base_trimmed}. Set GLADE_BOARD_VERSION=<x.y.z>."
  fi

  # Primary: follow GitHub's /releases/latest redirect (avoids API rate limits)
  if command -v curl >/dev/null 2>&1; then
    final_url="$(curl -fsSL -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" 2>/dev/null || true)"
    tag="${final_url##*/}"
    ver="${tag#v}"
    if [ -n "$ver" ] && is_strict_semver "$ver"; then
      printf '%s\n' "$ver"
      return
    fi
  fi

  # Fallback: GitHub Releases API
  api_file="$TMP_DIR/latest.json"
  fetch_to_file "https://api.github.com/repos/${REPO}/releases/latest" "$api_file"
  ver="$(extract_semver_from_text "$api_file" || true)"
  if [ -n "$ver" ] && is_strict_semver "$ver"; then
    printf '%s\n' "$ver"
    return
  fi
  fail "Could not determine latest glade-board release version. Set GLADE_BOARD_VERSION=<x.y.z>."
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

need_cmd tar
need_cmd awk
need_cmd mktemp

PLATFORM="$(detect_platform)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/glade-board-install.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

VERSION="$(resolve_version)"
ARCHIVE_NAME="glade-board-v${VERSION}-${PLATFORM}.tar.gz"
RELEASE_DIR_URL="${BASE_URL%/}/v${VERSION}"
ARCHIVE_PATH="${TMP_DIR}/${ARCHIVE_NAME}"
SUMS_PATH="${TMP_DIR}/SHA256SUMS"

log "Installing glade-board v${VERSION} (${PLATFORM})..."
fetch_to_file "${RELEASE_DIR_URL}/SHA256SUMS" "$SUMS_PATH"
fetch_to_file "${RELEASE_DIR_URL}/${ARCHIVE_NAME}" "$ARCHIVE_PATH"

EXPECTED_SHA="$(awk -v name="$ARCHIVE_NAME" '
  {
    f = $2
    sub(/^\*/, "", f)
    if (f == name) { print tolower($1); exit }
  }
' "$SUMS_PATH")"
[ -n "$EXPECTED_SHA" ] || fail "No SHA-256 entry found for ${ARCHIVE_NAME} in SHA256SUMS"

ACTUAL_SHA="$(sha256_file "$ARCHIVE_PATH")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  fail "SHA-256 mismatch for ${ARCHIVE_NAME}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}"
fi
log "Verified SHA-256 (${ACTUAL_SHA})"

VERSIONS_DIR="${ROOT_DIR}/versions"
STAGING_DIR="${VERSIONS_DIR}/.staging-${VERSION}-$$"
TARGET_DIR="${VERSIONS_DIR}/${VERSION}"
mkdir -p "$VERSIONS_DIR" "$BIN_DIR"
rm -rf "$STAGING_DIR"
mkdir -p "$STAGING_DIR"

tar -xzf "$ARCHIVE_PATH" -C "$STAGING_DIR"

# Support both flat (bin/, runtime/) and single top-level directory archives.
EXTRACTED_ROOT="$STAGING_DIR"
if [ ! -f "${EXTRACTED_ROOT}/bin/glade-board" ]; then
  for d in "$STAGING_DIR"/*; do
    if [ -d "$d" ] && [ -f "$d/bin/glade-board" ]; then
      EXTRACTED_ROOT="$d"
      break
    fi
  done
fi

[ -f "${EXTRACTED_ROOT}/bin/glade-board" ] || fail "Archive is missing bin/glade-board"
[ -f "${EXTRACTED_ROOT}/runtime/node" ] || fail "Archive is missing runtime/node"
[ -f "${EXTRACTED_ROOT}/runtime/cli.mjs" ] || fail "Archive is missing runtime/cli.mjs"
chmod 0755 "${EXTRACTED_ROOT}/bin/glade-board" "${EXTRACTED_ROOT}/runtime/node"

VER_OUT="$(GLADE_BOARD_DISPATCHED=1 "${EXTRACTED_ROOT}/bin/glade-board" --version 2>&1 || true)"
case "$VER_OUT" in
  *"$VERSION"*) ;;
  *) fail "Staged binary failed --version verification (expected ${VERSION}, got: ${VER_OUT})" ;;
esac

# Promote into versions/<version> without disturbing targets.toml or runtime state.
BACKUP_DIR=""
if [ -d "$TARGET_DIR" ]; then
  BACKUP_DIR="${VERSIONS_DIR}/.backup-${VERSION}-$$"
  mv "$TARGET_DIR" "$BACKUP_DIR"
fi
if [ "$EXTRACTED_ROOT" = "$STAGING_DIR" ]; then
  mv "$STAGING_DIR" "$TARGET_DIR"
else
  mv "$EXTRACTED_ROOT" "$TARGET_DIR"
  rm -rf "$STAGING_DIR"
fi
if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
  rm -rf "$BACKUP_DIR"
fi

BINARY_PATH="${TARGET_DIR}/bin/glade-board"
NODE_PATH="${TARGET_DIR}/runtime/node"
CLI_PATH="${TARGET_DIR}/runtime/cli.mjs"
INSTALLED_AT="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

STATE_TMP="${ROOT_DIR}/.current.json.tmp.$$"
cat > "$STATE_TMP" <<EOF
{
  "schemaVersion": 2,
  "version": "$(json_escape "$VERSION")",
  "origin": "managed",
  "binaryPath": "$(json_escape "$BINARY_PATH")",
  "nodePath": "$(json_escape "$NODE_PATH")",
  "cliPath": "$(json_escape "$CLI_PATH")",
  "installedAt": "$(json_escape "$INSTALLED_AT")"
}
EOF
mv -f "$STATE_TMP" "${ROOT_DIR}/current.json"

# Atomically install symlink launcher (cleanly replacing any legacy 0.4.0 shell shim).
LINK_TMP="${BIN_DIR}/.glade-board.tmp.$$"
rm -f "$LINK_TMP"
ln -s "$BINARY_PATH" "$LINK_TMP"
mv -f "$LINK_TMP" "${BIN_DIR}/glade-board"

log "Installed glade-board v${VERSION} -> ${TARGET_DIR}"
log "Launcher: ${BIN_DIR}/glade-board"

case ":${PATH:-}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    log "Note: ${BIN_DIR} is not currently on your PATH."
    log "Add it to your shell profile:"
    printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
    ;;
esac

if [ -f "$TARGETS_TOML" ]; then
  log "Existing targets.toml preserved at ${TARGETS_TOML}."
  log "Next: run 'glade-board status' (or 'glade-board setup' if upgrading from 0.4.0 to refresh the login service)."
else
  log "Next: run 'glade-board setup' to configure targets.toml and start the background login service."
fi
