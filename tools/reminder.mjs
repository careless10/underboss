#!/usr/bin/env node
// For the voice coordinator: reminders and alarms from Fake real-time, Tap and Chat ("حط منبه
// الخميس الساعة ٣", "remind me in 20 minutes to call Ali"). The same reminders as the Live voice's
// set_reminder: on his iPhone each one rings as an alarm, even on silent, with Stop and Snooze.
//
// Usage: node tools/reminder.mjs now
//        node tools/reminder.mjs set "YYYY-MM-DD HH:MM" <text…>   (24-hour, the Mac's local time)
//        node tools/reminder.mjs in <minutes> <text…>
//        node tools/reminder.mjs list
//        node tools/reminder.mjs cancel <number from list>
// Prints JSON: set → {"ok":true,"set":{"when","at","text"}}; list → {"ok":true,"now","reminders":[{"number","when","at","text"}]};
// cancel → {"ok":true,"cancelled":{…}}; a problem → {"ok":false,"error":"…"} (say it to him, or ask him what the error asks).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o, ok = true) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(ok ? 0 : 1)
}
const [action = 'list', ...rest] = process.argv.slice(2).map((a) => a.trim())
const usage = 'Usage: reminder.mjs now | set "YYYY-MM-DD HH:MM" <text> | in <minutes> <text> | list | cancel <number>'
if (action === 'now') {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  out({ ok: true, now: `${d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${pad(d.getHours())}:${pad(d.getMinutes())} (${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())})` })
}
let body
if (action === 'set') body = { action, time: rest[0], text: rest.slice(1).join(' ') }
else if (action === 'in') body = { action: 'set', in_minutes: Number(rest[0]), text: rest.slice(1).join(' ') }
else if (action === 'list') body = { action }
else if (action === 'cancel') body = { action, number: Number(rest[0]) }
else out({ ok: false, error: usage }, false)
if (body.action === 'set' && !body.time && !Number.isFinite(body.in_minutes)) out({ ok: false, error: usage }, false)

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." }, false)
}
const res = await fetch(bridgeUrl('/local/reminders'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Local-Token': token },
  body: JSON.stringify(body),
}).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
if (!res.ok) out({ ok: false, error: reply.error ?? `Refused (${res.status})`, ...(reply.now ? { now: reply.now } : {}) }, false)
out(reply)
