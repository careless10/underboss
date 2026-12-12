#!/usr/bin/env node
// For the voice coordinator on other people's copies: the optional WhatsApp add-on (server/app/services/whatsapp.ts).
// Every rule that matters is in the bridge: connecting needs the person's answer after the warning, and a message is
// sent only after they heard exactly that message and answered.
//
// Usage: node tools/whatsapp.mjs [status]
//        node tools/whatsapp.mjs connect [--new] ["+<number>"]     first the warning, then (with the number) a code for their phone
//        node tools/whatsapp.mjs use "<session>"                   a session of theirs that already reads their WhatsApp
//        node tools/whatsapp.mjs drafts | send <id> | cancel <id>
//        node tools/whatsapp.mjs disconnect                        first says what happens; again after their yes
// Prints one JSON line with "ok".
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o, ok = true) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(ok ? 0 : 1)
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." }, false)
}
const args = process.argv.slice(2)
const fresh = args.includes('--new')
const [op = 'status', ...rest] = args.filter((a) => a !== '--new')
const value = rest.join(' ').trim()
if (!['status', 'connect', 'use', 'drafts', 'send', 'cancel', 'disconnect'].includes(op) || (['use', 'send', 'cancel'].includes(op) && !value))
  out({ ok: false, error: 'Usage: node tools/whatsapp.mjs [status | connect [--new] ["+<number>"] | use "<session>" | drafts | send <id> | cancel <id> | disconnect]' }, false)

const res = await fetch(bridgeUrl('/local/whatsapp'), {
  method: 'POST',
  headers: { 'X-Local-Token': token, 'content-type': 'application/json' },
  body: JSON.stringify({ op, value, fresh }),
}).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
out(res.ok ? { ok: true, ...reply } : { ok: false, error: reply.error ?? `Refused (${res.status})` }, res.ok)
