#!/usr/bin/env node
// Claude Code `PermissionDenied` hook: when auto mode's permission check blocks an action, send a
// plain notification to the Voice app ("menawer-secretary was blocked: Production Deploy, bash
// bin/ship-ios.sh"), so Menawer knows; it also feeds the app's "Recently denied" list, where he can allow it from now on. It only informs;
// a hook can't turn a block into an approval. Never fails the session: errors are swallowed.
//
// Settings (~/.claude/settings.json):
//   "hooks": { "PermissionDenied": [{ "hooks": [{ "type": "command", "command": "node /Users/menawer/Projects/voice-bridge/bin/notify-blocked.mjs", "timeout": 10 }] }] }
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgePort } from './port.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = process.env.VOICE_BRIDGE_PORT || bridgePort()

async function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
  const token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()

  // Which session: its name from Claude Code's session registry, else the folder it runs in.
  let name = input.cwd ? path.basename(input.cwd) : 'A session'
  try {
    const dir = path.join(os.homedir(), '.claude', 'sessions')
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
      if (s.sessionId === input.session_id && s.name) name = s.name
    }
  } catch {}

  const reason = String(input.reason ?? '').match(/\[([^\]]+)\]/)?.[1] ?? 'permission check'
  const ti = input.tool_input ?? {}
  const what = String(ti.command ?? ti.file_path ?? ti.url ?? input.tool_name ?? '').replace(/\s+/g, ' ').slice(0, 160)

  // The Voice app's "Recently denied" list (the bridge keeps it; best effort).
  const told = await fetch(`http://127.0.0.1:${port}/local/denied`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-local-token': token },
    body: JSON.stringify({ input }),
    signal: AbortSignal.timeout(3000),
  })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
  if (told?.notified) return // the bridge sends the notification, in plain words

  await fetch(`http://127.0.0.1:${port}/local/notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-local-token': token },
    body: JSON.stringify({ title: `${name} was blocked: ${reason}`, body: `${what}\nOpen the session to approve it.` }),
    signal: AbortSignal.timeout(5000),
  })
}

main().catch(() => {}).finally(() => process.exit(0))
