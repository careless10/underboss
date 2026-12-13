#!/usr/bin/env node
// For the voice coordinator: a free table at a restaurant (server/app/services/restaurants.ts). It only reads; the
// restaurant's page opens on the person's phone after their yes, and they press the last button.
//
// Usage: node tools/restaurants.mjs list
//        node tools/restaurants.mjs check <id> --day <today|tomorrow|thursday|YYYY-MM-DD> --time <20:00> --people <2>
//        node tools/restaurants.mjs open <id of the check> [time] [ar]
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
const [op, ...args] = process.argv.slice(2)
const flags = {}
const plain = []
for (let i = 0; i < args.length; i++) {
  const m = /^--(day|time|people)(?:=(.*))?$/.exec(args[i])
  if (m) flags[m[1]] = m[2] ?? args[++i]
  else plain.push(args[i])
}
if (!['list', 'check', 'open'].includes(op) || (op !== 'list' && !plain[0]))
  out({ ok: false, error: 'Usage: node tools/restaurants.mjs list | check <id> --day <day> --time <20:00> --people <2> | open <id of the check> [time] [ar]' }, false)
const lang = plain.includes('ar') ? 'ar' : 'en'
const body = { op, id: plain[0], ...flags, ...(op === 'open' ? { time: plain.slice(1).filter((a) => a !== 'ar').join(' '), lang } : {}) }
const res = await fetch(bridgeUrl('/local/restaurants'), {
  method: 'POST',
  headers: { 'X-Local-Token': token, 'content-type': 'application/json' },
  body: JSON.stringify(body),
}).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
out(res.ok ? { ok: true, ...reply } : { ok: false, error: reply.error ?? `Refused (${res.status})` }, res.ok)
