#!/bin/sh
# Run the production build. Reads settings from server/.env.
# op:// references in server/.env (OPENAI_API_KEY, GEMINI_API_KEY) are resolved by the
# server itself in the background (app/services/secrets.ts), so startup never waits on
# 1Password, which can take 30 s or more under launchd.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$ROOT/server/build/bin/server.js" ] || { echo "Not built yet: run $ROOT/bin/build.sh" >&2; exit 1; }
cd "$ROOT/server/build"
export NODE_ENV=production
export ENV_PATH="$ROOT/server/"

# On Apple silicon, run on a native (arm64) Node even when the first `node` on PATH is an Intel
# build under Rosetta (Menawer's nvm default, 2026-11-23): Smart Turn's onnxruntime has no Intel
# Mac binary, and native is faster. Same major version, highest nvm one first, then a universal or
# Homebrew node. VOICE_NODE (a path) overrides it. Elsewhere nothing changes.
NODE=node
if [ -n "$VOICE_NODE" ]; then
  NODE="$VOICE_NODE"
elif [ "$(uname -s)" = Darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && [ "$(node -p process.arch 2>/dev/null)" != arm64 ]; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)"
  for n in $(ls -d "$HOME/.nvm/versions/node/v$major."* 2>/dev/null | sort -V -r | sed 's|$|/bin/node|') /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$n" ] && [ "$("$n" -p process.arch 2>/dev/null)" = arm64 ] && [ "$("$n" -p 'process.versions.node.split(".")[0]' 2>/dev/null)" = "$major" ]; then
      NODE="$n"
      break
    fi
  done
fi
echo "start.sh: $("$NODE" -p '`node ${process.version} ${process.arch}`' 2>/dev/null) ($NODE)" >&2
exec "$NODE" bin/server.js
