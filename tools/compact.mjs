#!/usr/bin/env node
// For the voice coordinator: compact one session's context when Menawer asks by voice ("compact
// fannan orchestrator"). Same as the robot card's Compact: the bridge types /brace-for-compact,
// then /compact, into that session once it's idle, and says on the call when it's done.
//
// Usage: node tools/compact.mjs <exact-session-name>
// Prints JSON: {"ok":true,"queued":bool} (queued = it's busy; it starts when the turn ends) or
// {"ok":false,"error":"…"}. Hidden sessions and the coordinator itself are refused.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(o.ok ? 0 : 1)
}
// A name may have spaces ("My puzzle game 2"), quoted or not.
const name = process.argv.slice(2).join(' ').trim()
if (!name || name.length > 120) out({ ok: false, error: 'Give the exact session name, e.g. fannan-orchestrator.' })
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." })
}
const res = await fetch(bridgeUrl('/local/compact'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Local-Token': token },
  body: JSON.stringify({ name }),
}).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." })
const body = await res.json().catch(() => ({}))
out(res.ok ? { ok: true, queued: Boolean(body.queued) } : { ok: false, error: body.error ?? `Refused (${res.status})` })
