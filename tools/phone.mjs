#!/usr/bin/env node
// For the voice coordinator: open directions or a web page on Menawer's phone from Fake real-time,
// Tap or Chat ("وديني الأفنيوز", "open that link"), like the Live voice's open_directions / open_link.
// It goes over a Live call if one is open, else to the phone running Fake real-time.
//
// Usage: node tools/phone.mjs maps <destination…>        (Google Maps directions, kept in Kuwait unless he names elsewhere)
//        node tools/phone.mjs link <https://…> [title…]  (opens in Safari; only an address you were given, never a guess)
//        node tools/phone.mjs show [from <session>] [<n>]  ("show me": the latest pictures, from that session if named,
//                                                          full screen at picture n; opens only if Voice is open on his phone)
// Prints JSON: {"ok":true,"via":"call"|"handsfree"}; a problem → {"ok":false,"error":"…"} (no phone reachable: put it as a
// [[link: …]] line instead, which shows on his screen).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o, ok = true) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(ok ? 0 : 1)
}
const [action, ...rest] = process.argv.slice(2).map((a) => a.trim())
const usage = 'Usage: phone.mjs maps <destination> | link <https://…> [title] | show [from <session>] [n]'
let body
if (action === 'show') {
  const args = [...rest]
  const n = /^\d+$/.test(args.at(-1) ?? '') ? Number(args.pop()) : 1
  if (args[0] === 'from') args.shift()
  body = { action, from: args.join(' '), index: n }
} else if (action === 'maps' && rest.join(' ').trim()) body = { action, destination: rest.join(' ').trim() }
else if (action === 'link' && rest[0]) body = { action, url: rest[0], title: rest.slice(1).join(' ') }
else out({ ok: false, error: usage }, false)

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." }, false)
}
const res = await fetch(bridgeUrl('/local/phone'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Local-Token': token },
  body: JSON.stringify(body),
}).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
if (!res.ok) out({ ok: false, error: reply.error ?? `Refused (${res.status})` }, false)
out(reply)
