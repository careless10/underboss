#!/usr/bin/env node
// Claude Code `PermissionRequest` hook: show a session's permission prompt (or AskUserQuestion) in
// the Voice app and wait for Menawer's tap (Allow / Deny / Always allow, or an option). His answer
// is printed as the hook's decision (code.claude.com/docs/en/hooks). When the bridge isn't running
// or nobody answers in time, it prints nothing, so the session shows its normal prompt: this hook
// can only pass on his answer, never decide by itself.
//
// Settings (~/.claude/settings.json), with a timeout a little above the bridge's wait (300 s):
//   "hooks": { "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "node /Users/menawer/Projects/voice-bridge/bin/permission-hook.mjs", "timeout": 330 }] }] }
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from './port.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const base = process.env.VOICE_BRIDGE_URL || bridgeUrl()
const startedAt = Date.now()

/**
 * How long Claude Code lets this hook run: its own `timeout` in ~/.claude/settings.json (read
 * only), else 330 s. The card in the app stays up until 30 s before that, so his tap always
 * reaches a hook that's still waiting; raising the timeout there is all it takes for a longer wait.
 */
function hookTimeoutSeconds() {
  // The Voice plugin's hook (plugin/hooks/hooks.json) says its own timeout here.
  if (Number(process.env.VOICE_HOOK_TIMEOUT) > 0) return Number(process.env.VOICE_HOOK_TIMEOUT)
  try {
    const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'))
    for (const m of s.hooks?.PermissionRequest ?? []) {
      for (const h of m.hooks ?? []) {
        if (String(h.command ?? '').includes('permission-hook.mjs') && Number(h.timeout) > 0) return Number(h.timeout)
      }
    }
  } catch {}
  return 330
}

async function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
  const token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
  const headers = { 'Content-Type': 'application/json', 'x-local-token': token }

  // Which session: its name from Claude Code's session registry, else the folder it runs in.
  let session = input.cwd ? path.basename(input.cwd) : 'A session'
  try {
    const dir = path.join(os.homedir(), '.claude', 'sessions')
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
      if (s.sessionId === input.session_id && s.name) session = s.name
    }
  } catch {}

  const timeout = hookTimeoutSeconds()
  const created = await fetch(`${base}/local/permission`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ input, session, waitSeconds: timeout - 30 }),
    signal: AbortSignal.timeout(5000),
  }).then((r) => (r.ok ? r.json() : null))
  if (!created?.id) return

  // Stop checking 15 s before Claude Code would kill the hook, leaving time to take the card down.
  const deadline = Math.min(created.expiresAt, startedAt + (timeout - 15) * 1000)
  while (Date.now() < deadline) {
    const r = await fetch(`${base}/local/permission/${created.id}?wait=25`, { headers, signal: AbortSignal.timeout(35_000) })
      .then((r) => (r.ok ? r.json() : { status: 'gone' }))
      .catch(() => ({ status: 'retry' }))
    if (r.status === 'answered') {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: r.decision } }))
      return
    }
    if (r.status === 'gone') return
    if (r.status === 'retry') await new Promise((res) => setTimeout(res, 2000))
  }
  // Out of time: take it off his screen; the session prompts as usual.
  await fetch(`${base}/local/permission/${created.id}/cancel`, { method: 'POST', headers, signal: AbortSignal.timeout(5000) }).catch(() => {})
}

main()
  .catch(() => {})
  .finally(() => process.exit(0))
