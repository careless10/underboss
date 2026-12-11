#!/bin/sh
# Entry point for the Underboss plugin's skills: makes sure Underboss has its own Node.js 22 in
# ~/.voice/node (downloaded once from nodejs.org and checked against nodejs.org's SHA-256 list; no
# admin password, no Homebrew, works from the Claude desktop app), then runs voice.mjs with it.
#   sh voice.sh install | page [--open] | start | status | update | uninstall [--keep-files]
# Windows (2026-12-11): Claude Code runs this in Git Bash; Node is the win-x64 zip, and paths given to
# Windows' node.exe are converted from /c/Users/… to C:/Users/… (cygpath -m).
set -e
VOICE_HOME="${VOICE_HOME:-$HOME/.voice}"
win=
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) win=1 ;; esac
if [ -n "$win" ]; then
  VOICE_HOME="$(cygpath -m "$VOICE_HOME")"
  NODE="$VOICE_HOME/node/node.exe"
else
  NODE="$VOICE_HOME/node/bin/node"
fi
export VOICE_HOME
if [ ! -x "$NODE" ]; then
  case "$(uname -s)" in
    Darwin) os=darwin ext=tar.gz ;;
    Linux) os=linux ext=tar.gz ;;
    MINGW* | MSYS* | CYGWIN*) os=win ext=zip ;;
    *) echo "Underboss can be set up on a Mac or a Windows PC." >&2; exit 1 ;;
  esac
  case "$(uname -m)" in arm64 | aarch64) arch=arm64 ;; *) arch=x64 ;; esac
  # A shell under Rosetta reports x86_64 on Apple silicon; the bridge wants the native build.
  [ "$os" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && arch=arm64
  # Windows on ARM runs the x64 build (Git Bash itself is x64 there).
  [ "$os" = win ] && arch=x64
  base="https://nodejs.org/dist/latest-v22.x"
  tmp="$(mktemp -d)"
  echo "› Downloading Node.js 22 for Underboss (once, about 50 MB)…"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(grep -o "node-v22[.0-9]*-$os-$arch\.$ext" "$tmp/SHASUMS256.txt" | head -n 1)"
  [ -n "$file" ] || { echo "No Node.js 22 download found for $os-$arch." >&2; exit 1; }
  curl -fsSL "$base/$file" -o "$tmp/$file"
  if command -v shasum >/dev/null 2>&1; then sum="shasum -a 256"; else sum=sha256sum; fi
  (cd "$tmp" && grep "  $file\$" SHASUMS256.txt | $sum -c - >/dev/null) || { echo "The Node.js download failed its checksum; try again." >&2; exit 1; }
  if [ "$ext" = zip ]; then
    unzip -q "$tmp/$file" -d "$tmp"
  else
    tar -xzf "$tmp/$file" -C "$tmp"
  fi
  mkdir -p "$VOICE_HOME"
  rm -rf "$VOICE_HOME/node"
  mv "$tmp/${file%.$ext}" "$VOICE_HOME/node"
  rm -rf "$tmp"
  echo "✓ Node.js $("$NODE" -v) ready"
fi
here="$(cd "$(dirname "$0")" && pwd)"
# Install and update always run the newest Underboss: when this computer has Underboss's own clone of its code
# (~/.voice/src, which the invite page's message makes), it is fetched first and its copy of this script runs, from
# whichever copy was started (the clone itself, or the plugin's folder that Claude Code keeps, which only changes when
# Claude Code refreshes the plugin). So "try again" or "update Underboss" always gets the latest fixes (2026-12-11:
# a retry on Menawer's PC re-ran the old copy). If the fetch fails (offline), the clone runs only when this script is
# the clone itself; otherwise this copy carries on.
# (|| true: without that clone, e.g. a setup from the plugin itself, `set -e` ended the script here without a word.)
src="$(cd "$VOICE_HOME/src" 2>/dev/null && pwd || true)"
if { [ "$1" = install ] || [ "$1" = update ]; } && [ -z "$UB_SELF_UPDATED" ] && [ -n "$src" ] && [ -d "$src/.git" ] && [ -f "$src/plugin/scripts/voice.sh" ]; then
  echo "› Getting the newest Underboss…"
  fetched=
  if git -C "$src" pull -q --ff-only 2>/dev/null; then fetched=1
  elif git -C "$src" fetch -q origin 2>/dev/null && git -C "$src" reset -q --hard FETCH_HEAD 2>/dev/null; then fetched=1
  fi
  if [ -n "$fetched" ] || [ "$here" = "$src/plugin/scripts" ]; then
    UB_SELF_UPDATED=1
    export UB_SELF_UPDATED
    exec sh "$src/plugin/scripts/voice.sh" "$@"
  fi
fi
[ -n "$win" ] && here="$(cygpath -m "$here")"
exec "$NODE" "$here/voice.mjs" "$@"
