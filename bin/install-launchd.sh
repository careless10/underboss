#!/bin/sh
# Keep the bridge (and optionally Caddy) running in the background on this Mac, starting at login.
#   bin/install-launchd.sh            bridge only
#   bin/install-launchd.sh --caddy    bridge + Caddy HTTPS proxy (needs VOICE_DOMAIN and ACME_EMAIL in server/.env)
# Remove: launchctl bootout gui/$(id -u)/local.voice-bridge  (and local.voice-bridge-caddy)
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
LOGS="$HOME/Library/Logs"
NODE_DIR="$(dirname "$(command -v node)")"
CLAUDE_DIR="$(dirname "$(command -v claude)")"
PATH_VALUE="$NODE_DIR:$CLAUDE_DIR:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p "$AGENTS" "$LOGS"

write_agent() { # label, program args (xml), extra env (xml)
  cat > "$AGENTS/$1.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key><array>$2</array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$PATH_VALUE</string>
    <key>HOME</key><string>$HOME</string>$3
  </dict>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOGS/$1.log</string>
  <key>StandardErrorPath</key><string>$LOGS/$1.log</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$1" 2>/dev/null || true
  # Right after a bootout launchd often answers "Bootstrap failed: 5: Input/output error" while the
  # old process is still stopping; it works a few seconds later. Without the retry the service
  # stayed unloaded (2026-12-09 22:20, the plugin's Voice Dev bridge).
  n=0
  until launchctl bootstrap "gui/$(id -u)" "$AGENTS/$1.plist" 2>/dev/null; do
    n=$((n + 1))
    [ "$n" -lt 10 ] || { echo "launchctl bootstrap $1 failed" >&2; exit 1; }
    sleep 1
  done
  echo "✓ $1 loaded (log: $LOGS/$1.log)"
}

# VOICE_LABEL=local.voice-bridge-dev for the Voice Dev test bridge (bin/dev.mjs); unset = his real one.
write_agent "${VOICE_LABEL:-local.voice-bridge}" "<string>/bin/sh</string><string>$ROOT/bin/start.sh</string>" ""

if [ "$1" = "--caddy" ]; then
  CADDY="$(command -v caddy || true)"
  [ -n "$CADDY" ] || { echo "caddy not found: brew install caddy" >&2; exit 1; }
  DOMAIN="$(grep -E '^VOICE_DOMAIN=' "$ROOT/server/.env" | cut -d= -f2-)"
  EMAIL="$(grep -E '^ACME_EMAIL=' "$ROOT/server/.env" | cut -d= -f2-)"
  [ -n "$DOMAIN" ] && [ -n "$EMAIL" ] || { echo "Set VOICE_DOMAIN and ACME_EMAIL in server/.env" >&2; exit 1; }
  write_agent local.voice-bridge-caddy \
    "<string>$CADDY</string><string>run</string><string>--config</string><string>$ROOT/deploy/Caddyfile</string><string>--adapter</string><string>caddyfile</string>" \
    "
    <key>VOICE_DOMAIN</key><string>$DOMAIN</string>
    <key>ACME_EMAIL</key><string>$EMAIL</string>
    <key>XDG_DATA_HOME</key><string>$HOME/Library/Application Support</string>"
fi
