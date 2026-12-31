#!/usr/bin/env bash
# Install fader into a user-local prefix on macOS.
# Usage: bash packaging/install.sh [--prefix <dir>]

set -euo pipefail

TAP_FORMULA_URL="https://raw.githubusercontent.com/simpajj/homebrew-tap/main/Formula/fader.rb"
PREFIX="${FADER_PREFIX:-$HOME/.local}"

usage() {
  cat <<'EOF'
Install fader into a user-local prefix on macOS.

Usage:
  install.sh [--prefix <dir>]

Options:
  --prefix <dir>  Install under <dir> (default: $HOME/.local or FADER_PREFIX)
  -h, --help      Show this help

The release URL and SHA-256 are read from the public Homebrew tap formula,
so the downloaded tag tarball is integrity-checked. Requires macOS and
Node.js 26+. Pi must be installed separately.
EOF
}

die() {
  printf 'fader install: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'fader install: warning: %s\n' "$*" >&2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix)
      [ "$#" -ge 2 ] || die "--prefix requires a directory"
      PREFIX="$2"
      shift 2
      ;;
    --prefix=*)
      PREFIX="${1#--prefix=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1 (try --help)"
      ;;
  esac
done

case "$PREFIX" in
  /*) ;;
  *) die "prefix must be an absolute path: $PREFIX" ;;
esac

[ "$(uname -s)" = "Darwin" ] || die "fader supports macOS only (macOS Seatbelt is required)"

for tool in curl tar shasum sed grep awk; do
  command -v "$tool" >/dev/null 2>&1 || die "required tool not found: $tool"
done

if ! command -v node >/dev/null 2>&1; then
  die "Node.js 26+ is required. Install it with: brew install node"
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) die "could not determine Node.js version; install Node.js 26+ with: brew install node" ;;
esac
if [ "$NODE_MAJOR" -lt 26 ]; then
  die "Node.js 26+ is required (found $(node --version)). Upgrade with: brew upgrade node"
fi

if ! command -v git >/dev/null 2>&1; then
  die "Git is required. Install it with: brew install git (or xcode-select --install)"
fi
if ! command -v tmux >/dev/null 2>&1; then
  warn "tmux not found; install it with 'brew install tmux' (or use Rex as the terminal backend)"
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/fader-install.XXXXXX")"
stage=""
cleanup() {
  rm -rf "$tmp"
  if [ -n "$stage" ]; then
    rm -rf "$stage"
  fi
}
trap cleanup EXIT

printf 'Fetching latest fader release metadata...\n'
curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 \
  "$TAP_FORMULA_URL" -o "$tmp/fader.rb"

TARBALL_URL="$(sed -n 's/^[[:space:]]*url[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp/fader.rb" | head -n 1)"
TARBALL_SHA256="$(sed -n 's/^[[:space:]]*sha256[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp/fader.rb" | head -n 1)"
TARBALL_SHA256="$(printf '%s' "$TARBALL_SHA256" | tr 'A-F' 'a-f')"

[ -n "$TARBALL_URL" ] || die "could not read release URL from tap formula"
printf '%s' "$TARBALL_SHA256" | grep -Eq '^[0-9a-f]{64}$' \
  || die "formula sha256 is missing or invalid: ${TARBALL_SHA256:-<empty>}"
case "$TARBALL_URL" in
  https://github.com/*/archive/refs/tags/v*.tar.gz) ;;
  *) die "unexpected release URL in tap formula: $TARBALL_URL" ;;
esac

TAG="${TARBALL_URL##*/}"
TAG="${TAG%.tar.gz}"
VERSION="${TAG#v}"
[ -n "$VERSION" ] || die "could not determine version from release URL"

printf 'Downloading fader %s...\n' "$VERSION"
curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 \
  "$TARBALL_URL" -o "$tmp/fader.tar.gz"
ACTUAL_SHA256="$(shasum -a 256 "$tmp/fader.tar.gz" | awk '{print $1}' | tr 'A-F' 'a-f')"
if [ "$ACTUAL_SHA256" != "$TARBALL_SHA256" ]; then
  die "sha256 mismatch for $TARBALL_URL (expected $TARBALL_SHA256, got $ACTUAL_SHA256)"
fi

tar -xzf "$tmp/fader.tar.gz" -C "$tmp"
SRC=""
for candidate in "$tmp"/fader-*; do
  if [ -d "$candidate" ]; then
    SRC="$candidate"
    break
  fi
done
[ -n "$SRC" ] || die "extracted archive did not contain a fader-* source directory"

SHARE_DIR="$PREFIX/share"
INSTALL_DIR="$SHARE_DIR/fader"
BIN_DIR="$PREFIX/bin"
ZSH_DIR="$SHARE_DIR/zsh/site-functions"

if [ -e "$BIN_DIR/fader" ] && [ ! -L "$BIN_DIR/fader" ]; then
  die "$BIN_DIR/fader already exists and is not a symlink; remove it or use --prefix"
fi

mkdir -p "$SHARE_DIR" "$BIN_DIR" "$ZSH_DIR"
stage="$(mktemp -d "$SHARE_DIR/.fader-install.XXXXXX")"
cp -R \
  "$SRC/bin" \
  "$SRC/src" \
  "$SRC/extensions" \
  "$SRC/completions" \
  "$SRC/docs" \
  "$SRC/assets" \
  "$SRC/package.json" \
  "$SRC/LICENSE" \
  "$SRC/README.md" \
  "$stage/"
chmod +x "$stage/bin/fader"

backup=""
if [ -e "$INSTALL_DIR" ] || [ -L "$INSTALL_DIR" ]; then
  backup="$INSTALL_DIR.backup.$$"
  rm -rf "$backup"
  mv "$INSTALL_DIR" "$backup"
fi
if ! mv "$stage" "$INSTALL_DIR"; then
  if [ -n "$backup" ]; then
    mv "$backup" "$INSTALL_DIR"
  fi
  die "failed to move fader into $INSTALL_DIR"
fi
stage=""
if [ -n "$backup" ]; then
  rm -rf "$backup"
fi

ln -sf "$INSTALL_DIR/bin/fader" "$BIN_DIR/fader"
ln -sf "$INSTALL_DIR/completions/fader.zsh" "$ZSH_DIR/_fader"

INSTALLED_VERSION="$("$BIN_DIR/fader" --version)"
printf 'Installed fader %s to %s\n' "$INSTALLED_VERSION" "$INSTALL_DIR"
printf 'Linked %s\n' "$BIN_DIR/fader"
printf 'Installed Zsh completion at %s/_fader\n' "$ZSH_DIR"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    printf '\n%s is not on your PATH. Add this to your shell profile:\n' "$BIN_DIR"
    printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
    ;;
esac

case ":${fpath:-}:" in
  *":$ZSH_DIR:"*) ;;
  *)
    printf '\nIf %s is not already in your Zsh fpath, add this to ~/.zshrc before compinit:\n' "$ZSH_DIR"
    printf '  fpath=("%s" $fpath)\n' "$ZSH_DIR"
    ;;
esac

if ! command -v pi >/dev/null 2>&1; then
  printf '\nfader requires Pi, installed separately:\n'
  printf '  npm install -g --ignore-scripts @earendil-works/pi-coding-agent\n'
fi

printf '\nNext steps:\n  fader init\n  fader doctor\n'
