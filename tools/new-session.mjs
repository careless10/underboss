#!/usr/bin/env node
// For the voice coordinator: open a new Claude session on this computer (server/app/services/new_session.ts). Refused
// unless the person themselves is being answered.
//
// Usage: node tools/new-session.mjs folders ["words"]
//        node tools/new-session.mjs rename "<its name>" "<new name>"
//        node tools/new-session.mjs respawn "<its name>"
//        node tools/new-session.mjs open "<name>" [--folder "<full path>"] [--create] [--protected-ok] --task "<first message>"
// Prints one JSON line. folders: {"ok":true,"folders":[{"name","folder"}],"newOnesGoIn":"…"}
//   rename: {"ok":true,"renamed":true,"name"} | {"renamed":false,"later":true} | {"renamed":false,"nickname":"…"} | {"taken"|"several"|"notFound"…,"hint"}
//   respawn: {"respawned":true,"name"} | {"respawned":false,"queued":true} | {"notBackground"|"several"|"notFound"|"self":true,"hint"}
//   open: {"ok":true,"opened":true,"name","folder","newFolder"} | {"opened":false,"taken"|"noFolder"|"needsApproval"|"protectedFolder"|"failed":true,"hint"}
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o, ok = true) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(ok ? 0 : 1)
}
const usage = () => out({ ok: false, error: 'Usage: new-session.mjs folders ["words"] | rename "<its name>" "<new name>" | respawn "<its name>" | open "<name>" [--folder "<full path>"] [--create] [--protected-ok] --task "<first message>"' }, false)
const args = process.argv.slice(2)
const op = args.shift()
const body = { op }
if (op === 'folders') {
  if (args.length > 1) usage()
  body.words = args[0] ?? ''
} else if (op === 'rename') {
  if (args.length !== 2) usage()
  ;[body.from, body.to] = args
} else if (op === 'respawn') {
  if (args.length !== 1) usage()
  body.name = args[0]
} else if (op === 'open') {
  while (args.length) {
    const a = args.shift()
    if (a === '--create') body.create = true
    else if (a === '--protected-ok') body.protectedOk = true
    else if ((a === '--folder' || a === '--task') && args.length) body[a.slice(2)] = args.shift()
    else if (!a.startsWith('--') && body.name === undefined) body.name = a
    else usage()
  }
  if (!body.name || !body.task) usage()
} else usage()
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." }, false)
}
const res = await fetch(bridgeUrl('/local/new-session'), { method: 'POST', headers: { 'X-Local-Token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
out(res.ok ? { ok: true, ...reply } : { ok: false, error: reply.error ?? `Refused (${res.status})` }, res.ok)
