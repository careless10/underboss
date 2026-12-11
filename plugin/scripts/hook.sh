#!/bin/sh
# Underboss's Claude Code hooks (plugin/hooks/hooks.json). Quick and silent when Underboss isn't set up on
# this computer, so the plugin costs nothing until /underboss:setup has run.
#   permission     a session wants permission: the card goes to the Underboss app (bin/permission-hook.mjs)
#   denied         auto mode refused something: tell the phone (bin/notify-blocked.mjs)
#   session-start  make sure the bridge and its tunnel are running (voice.mjs ensure); prints nothing,
#                  since SessionStart output would be added to the session's context
# On Windows Claude Code runs hooks in Git Bash; node.exe gets C:/… paths (cygpath -m).
VOICE_HOME="${VOICE_HOME:-$HOME/.voice}"
NODE="$VOICE_HOME/node/bin/node"
here="$(dirname "$0")"
case "$(uname -s)" in
  MINGW* | MSYS* | CYGWIN*)
    VOICE_HOME="$(cygpath -m "$VOICE_HOME")"
    NODE="$VOICE_HOME/node/node.exe"
    here="$(cygpath -m "$here")"
    ;;
esac
BRIDGE="$VOICE_HOME/bridge"
[ -f "$VOICE_HOME/config.json" ] && [ -x "$NODE" ] || exit 0
case "$1" in
  permission) VOICE_HOOK_TIMEOUT="${VOICE_HOOK_TIMEOUT:-330}" exec "$NODE" "$BRIDGE/bin/permission-hook.mjs" ;;
  denied) exec "$NODE" "$BRIDGE/bin/notify-blocked.mjs" ;;
  session-start) VOICE_HOME="$VOICE_HOME" "$NODE" "$here/voice.mjs" ensure >/dev/null 2>&1 </dev/null ;;
esac
exit 0
