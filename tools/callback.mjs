#!/usr/bin/env node
// For the voice coordinator: "call me when it's done" / "call me if anyone needs me" from Fake
// real-time, Tap or Chat (outside a Live call, where the voice hangs up with "call me back" itself).
// Arms the same call-back: for up to 8 hours the bridge rings his iPhone once a session needs him
// (blocked, question, error) or the work he's waiting for is finished, then disarms. While Fake
// real-time is running it waits (that says updates itself) and rings after he stops it.
//
// Usage: node tools/callback.mjs arm [hours] | cancel | status
// Prints JSON: {"armed":bool,"until":"…"|null,"rings":bool,"phone":bool,"held":[…]} or {"ok":false,"error":"…"}.
// rings=false: he turned "Call me back" off in Settings (he gets a notification instead).
// phone=false: no iPhone registered for calls.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o, ok = true) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(ok ? 0 : 1)
}
const action = (process.argv[2] ?? 'status').trim()
if (!['arm', 'cancel', 'status'].includes(action)) out({ ok: false, error: 'Usage: callback.mjs arm [hours] | cancel | status' }, false)
const hours = Number(process.argv[3]) || undefined
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." }, false)
}
const res = await fetch(bridgeUrl('/local/callback'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Local-Token': token },
  body: JSON.stringify({ action, hours }),
}).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const body = await res.json().catch(() => ({}))
if (!res.ok) out({ ok: false, error: body.error ?? `Refused (${res.status})` }, false)
out(body)
