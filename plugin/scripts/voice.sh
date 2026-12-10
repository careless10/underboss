#!/bin/sh
# Entry point for the Underboss plugin's skills: makes sure Underboss has its own Node.js 22 in
# ~/.voice/node (downloaded once from nodejs.org and checked against nodejs.org's SHA-256 list; no
# admin password, no Homebrew, works from the Claude desktop app), then runs voice.mjs with it.
#   sh voice.sh install | page [--open] | start | status | update | uninstall [--keep-files]
set -e
VOICE_HOME="${VOICE_HOME:-$HOME/.voice}"
export VOICE_HOME
NODE="$VOICE_HOME/node/bin/node"
if [ ! -x "$NODE" ]; then
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) echo "Underboss can be set up on a Mac for now (Windows is coming)." >&2; exit 1 ;;
  esac
  case "$(uname -m)" in arm64 | aarch64) arch=arm64 ;; *) arch=x64 ;; esac
  # A shell under Rosetta reports x86_64 on Apple silicon; the bridge wants the native build.
  [ "$os" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && arch=arm64
  base="https://nodejs.org/dist/latest-v22.x"
  tmp="$(mktemp -d)"
  echo "› Downloading Node.js 22 for Underboss (once, about 50 MB)…"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(grep -o "node-v22[.0-9]*-$os-$arch\.tar\.gz" "$tmp/SHASUMS256.txt" | head -n 1)"
  [ -n "$file" ] || { echo "No Node.js 22 download found for $os-$arch." >&2; exit 1; }
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep "  $file\$" SHASUMS256.txt | shasum -a 256 -c - >/dev/null) || { echo "The Node.js download failed its checksum; try again." >&2; exit 1; }
  tar -xzf "$tmp/$file" -C "$tmp"
  mkdir -p "$VOICE_HOME"
  rm -rf "$VOICE_HOME/node"
  mv "$tmp/${file%.tar.gz}" "$VOICE_HOME/node"
  rm -rf "$tmp"
  echo "✓ Node.js $("$NODE" -v) ready"
fi
exec "$NODE" "$(dirname "$0")/voice.mjs" "$@"
