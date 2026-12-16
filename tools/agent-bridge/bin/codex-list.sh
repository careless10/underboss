#!/usr/bin/env bash
# List OpenAI Codex threads on this machine, optionally filtered by name/title substring.
# Usage: codex-list.sh [name-filter]
set -uo pipefail
DB="$HOME/.codex/state_5.sqlite"
LOCKS="$HOME/.codex/thread-writer-locks"
FILTER="${1:-}"

if [ ! -f "$DB" ]; then
  echo "no Codex state DB at $DB (Codex CLI not installed or never run)"
  exit 1
fi

WHERE="archived=0"
if [ -n "$FILTER" ]; then
  ESC=$(printf '%s' "$FILTER" | sed "s/'/''/g")
  WHERE="$WHERE AND lower(COALESCE(NULLIF(name,''),title)) LIKE lower('%$ESC%')"
fi

sqlite3 -readonly -separator '|' "$DB" "
SELECT id,
       COALESCE(NULLIF(name,''),NULLIF(title,''),'(untitled)'),
       cwd,
       datetime(created_at,'unixepoch','localtime'),
       datetime(COALESCE(recency_at,updated_at),'unixepoch','localtime'),
       CASE WHEN rollout_path LIKE '%rollout-2026-09-05T07-44%' THEN 'imported-from-claude' ELSE 'native' END,
       tokens_used
FROM threads
WHERE $WHERE
ORDER BY COALESCE(recency_at,updated_at) DESC;" 2>&1 | while IFS='|' read -r id name cwd created last origin tokens; do
  lock=""
  [ -e "$LOCKS/$id.lock" ] && lock=" [OPEN NOW - codex-send.sh will route via 'codex queue']"
  printf '%s  "%s"\n    cwd=%s  created=%s  last=%s  origin=%s  tokens_used=%s%s\n' \
    "$id" "$name" "$cwd" "$created" "$last" "$origin" "$tokens" "$lock"
done
