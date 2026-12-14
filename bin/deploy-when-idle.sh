#!/bin/sh
# Build the current working tree and put it live without ever cutting a call.
#   bin/deploy-when-idle.sh          (waits for calls to end)
#   bin/deploy-when-idle.sh --now    (deploys at once and ends any open call; when he asks)
#   bin/deploy-when-idle.sh --from <folder>   builds that copy of the code instead of this folder's (a release that
#                                    leaves out work he hasn't approved yet); it goes live here the same way
#
# 1. Builds the web app and server in .staging/ (a scratch copy, gitignored), so the
#    running bridge keeps serving from server/build until the swap.
# 2. Waits until no Live call is open and nothing call-related happened for 20 s, and until Voice mode is off, the
#    app isn't on screen and no request is being answered (the bridge's own `quiet`, 3 looks in a row).
# 3. Swaps the build into server/build (dependencies included) and restarts the
#    local.voice-bridge LaunchAgent, then checks /healthz.
#
# Menawer allowed this one script in his Claude Code settings so a "deploy" he gives by
# voice (via voice-coordinator) can run without him typing it in a session.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAGE="$ROOT/.staging"
NOW=""; SRC="$ROOT"
while [ $# -gt 0 ]; do
  case "$1" in
    --now) NOW=1 ;;
    --from) SRC="$(cd "$2" && pwd)"; shift ;;
    *) echo "unknown: $1"; exit 1 ;;
  esac
  shift
done
# VOICE_LABEL picks the LaunchAgent (and its log): local.voice-bridge-dev for the Voice Dev test bridge
# (bin/dev.mjs deploy). Unset = his real bridge, as always.
LABEL="${VOICE_LABEL:-local.voice-bridge}"
LOG="$HOME/Library/Logs/$LABEL.log"
PORT="$(sed -n 's/^PORT=\([0-9][0-9]*\)$/\1/p' "$ROOT/server/.env" 2>/dev/null | head -1)"; PORT="${PORT:-3333}" # the bridge's port (server/.env)

[ -f "$SRC/server/adonisrc.ts" ] && [ -f "$SRC/mobile/app.json" ] || { echo "no Voice code in $SRC"; exit 1; }
echo "› staging a build of $SRC in $STAGE"
mkdir -p "$STAGE"
rsync -a --delete \
  --exclude node_modules --exclude .staging --exclude .git --exclude 'server/build' --exclude mobile \
  --exclude storage --exclude 'server/public' --exclude 'e2e/out' --exclude eval \
  "$SRC/" "$STAGE/"
ln -sfn "$ROOT/server/node_modules" "$STAGE/server/node_modules"
ln -sfn "$ROOT/web/node_modules" "$STAGE/web/node_modules"
(cd "$STAGE/web" && npx vite build >/dev/null)
# The phone app's web build, at /app/ (built from the mobile/ folder itself, which isn't staged).
bash "$SRC/bin/build-mobile-web.sh" "$STAGE/server/public/app" >/dev/null
(cd "$STAGE/server" && node ace build >/dev/null)
(cd "$STAGE/server/build" && npm ci --omit=dev --no-audit --no-fund >/dev/null)
echo "› build ready"

open_call() {
  grep -a -E '"msg":"(liveg: (phone connected|call ended)|live: session (started|closed))' "$LOG" | tail -400 | node -e '
    let g = false, l = false
    for (const x of require("fs").readFileSync(0, "utf8").trim().split("\n")) {
      try {
        const j = JSON.parse(x)
        if (j.msg === "liveg: phone connected") g = true
        if (j.msg === "liveg: call ended") g = false
        if (j.msg === "live: session started") l = true
        if (j.msg === "live: session closed") l = false
      } catch {}
    }
    process.exit(g || l ? 0 : 1)'
}
recent() {
  t=$(grep -a -E '"msg":"(live|liveg):' "$LOG" | tail -1 | node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).time))}catch{process.stdout.write("0")}')
  [ $(( $(date +%s)000 - t )) -lt 20000 ]
}

in_use() { # Voice mode, the app on screen, or a request being answered; a bridge that can't say counts as not in use
  node -e '
    const fs = require("fs")
    const look = async () => {
      const token = fs.readFileSync(process.argv[1] + "/storage/local-token", "utf8").trim()
      const r = await fetch("http://127.0.0.1:" + process.argv[2] + "/local/status", { headers: { "x-local-token": token }, signal: AbortSignal.timeout(4000) })
      return r.ok && (await r.json()).quiet === false
    }
    ;(async () => {
      for (let i = 0; i < 3; i++) {
        if (await look().catch(() => false)) process.exit(0)
        await new Promise((ok) => setTimeout(ok, 5000))
      }
      process.exit(1)
    })()' "$ROOT" "$PORT"
}

set +e
if [ -n "$NOW" ]; then
  echo "$(date +%T) deploying now (asked for), even if a call is open"
else
  while open_call || recent || in_use; do sleep 10; done
  echo "$(date +%T) no call open: deploying"
fi
rsync -a --delete "$STAGE/server/build/" "$ROOT/server/build/"
rsync -a --delete "$STAGE/server/build/public/" "$ROOT/server/public/"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
for i in $(seq 1 30); do curl -sf http://127.0.0.1:$PORT/healthz >/dev/null && break; sleep 1; done
echo "$(date +%T) healthz: $(curl -s http://127.0.0.1:$PORT/healthz)"
