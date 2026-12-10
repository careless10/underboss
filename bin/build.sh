#!/bin/sh
# Build the phone app and the server for production.
#   bin/build.sh
# Output: server/build (run it with bin/start.sh).
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "› web: install + build into server/public"
cd "$ROOT/web" && npm ci --no-audit --no-fund && npm run build

echo "› server: install + compile into server/build"
cd "$ROOT/server" && npm ci --no-audit --no-fund && node ace build
cd "$ROOT/server/build" && npm ci --omit=dev --no-audit --no-fund

echo "✓ built. Start with: $ROOT/bin/start.sh"
