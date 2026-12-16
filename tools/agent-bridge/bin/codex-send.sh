#!/usr/bin/env bash
# Send a message into a Codex thread by name or id.
# Usage: codex-send.sh <name-or-uuid> "message" [--write] [--yes] [--force-resume]
#
# Auto-picks the delivery mechanism based on whether the thread is currently
# open in a Codex client (ChatGPT app / codex agents TUI):
#   - LOCKED (open right now)  -> `codex queue`  : drops the message into that
#     live session's own queue; the client that has it open picks it up on
#     its own next turn. Does not fight the writer lock, cost not visible to
#     us (the live session pays for its own turn, not a history replay here).
#   - NOT locked (dormant)     -> `codex exec resume` : spins the thread up
#     itself to answer. Only works because nothing else is attached, but it
#     REPLAYS THE ENTIRE THREAD HISTORY every call - cost scales with the
#     thread's prior tokens_used, not with your message length.
#
# --write        allow the turn to edit files / run commands (resume path only;
#                sandbox=workspace-write instead of the default read-only).
# --yes          skip the cost/mechanism confirmation prompt.
# --force-resume use `codex exec resume` even if unlocked-looking; mostly for
#                debugging - normally just let this script choose.
set -uo pipefail
DB="$HOME/.codex/state_5.sqlite"
LOCKS="$HOME/.codex/thread-writer-locks"

TARGET="${1:-}"; MSG="${2:-}"
SANDBOX="read-only"
AUTOYES=0
FORCE_RESUME=0
for a in "${@:3}"; do
  case "$a" in
    --write) SANDBOX="workspace-write" ;;
    --yes) AUTOYES=1 ;;
    --force-resume) FORCE_RESUME=1 ;;
  esac
done

if [ -z "$TARGET" ] || [ -z "$MSG" ]; then
  echo "usage: codex-send.sh <name-or-uuid> \"message\" [--write] [--yes]" >&2
  exit 1
fi

UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

if echo "$TARGET" | grep -qiE "$UUID_RE"; then
  ID="$TARGET"
  ROW=$(sqlite3 -readonly -separator '|' "$DB" "
    SELECT id, COALESCE(NULLIF(name,''),title), tokens_used
    FROM threads WHERE id='$ID';")
  [ -z "$ROW" ] && { echo "no Codex thread with id $ID"; exit 1; }
else
  ESC=$(printf '%s' "$TARGET" | sed "s/'/''/g")
  MATCHES=$(sqlite3 -readonly -separator '|' "$DB" "
    SELECT id, COALESCE(NULLIF(name,''),title), tokens_used
    FROM threads
    WHERE archived=0 AND lower(COALESCE(NULLIF(name,''),title)) = lower('$ESC')
    ORDER BY COALESCE(recency_at,updated_at) DESC;")
  [ -z "$MATCHES" ] && { echo "no Codex thread named '$TARGET' (try codex-list.sh '$TARGET' to search loosely)"; exit 1; }
  N=$(printf '%s\n' "$MATCHES" | wc -l | tr -d ' ')
  if [ "$N" -gt 1 ]; then
    echo "$N Codex threads share the name '$TARGET' - refusing to guess. Candidates:"
    printf '%s\n' "$MATCHES" | while IFS='|' read -r id name tok; do
      echo "  $id  \"$name\"  tokens_used=$tok"
    done
    echo "Re-run with the exact id instead of the name."
    exit 2
  fi
  ROW="$MATCHES"
  ID=$(printf '%s' "$ROW" | cut -d'|' -f1)
fi

NAME=$(printf '%s' "$ROW" | cut -d'|' -f2)
TOKENS=$(printf '%s' "$ROW" | cut -d'|' -f3)

LOCKED=0
[ -e "$LOCKS/$ID.lock" ] && LOCKED=1

if [ "$LOCKED" -eq 1 ] && [ "$FORCE_RESUME" -ne 1 ]; then
  if [ "$AUTOYES" -ne 1 ]; then
    echo "Thread $ID (\"$NAME\") is open right now in a Codex client - routing via 'codex queue'"
    echo "(delivered async, picked up at that client's next turn; not a synchronous reply)."
    echo "  (pass --yes to skip this notice)"
  fi
  codex queue --thread "$ID" --message "$MSG"
  exit $?
fi

if [ "$AUTOYES" -ne 1 ]; then
  echo "About to resume Codex thread $ID (\"$NAME\") via 'codex exec resume'."
  echo "  sandbox: $SANDBOX"
  echo "  prior tokens_used: $TOKENS  <- resume REPLAYS the full thread; cost scales with this, not with your message."
  echo "  (pass --yes to skip this notice)"
fi

exec codex exec --sandbox "$SANDBOX" resume --skip-git-repo-check "$ID" "$MSG"
