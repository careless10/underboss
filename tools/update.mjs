#!/usr/bin/env node
// For the voice coordinator: is there a newer Underboss for this computer, and install it when the person says so
// (server/app/services/asked_update.ts). `now` is refused unless the person themselves is being answered.
//
// Usage: node tools/update.mjs check | now
// Prints JSON. check: {"ok":true,"installed":"0.6.29","newest":"0.6.30","update":true}
//              now:   {"ok":true,"started":true,"from":…,"to":…} | {"newestAlready":true} | {"alreadyRunning":true}
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o, ok = true) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(ok ? 0 : 1)
}
const op = process.argv[2]
if (process.argv.length !== 3 || !['check', 'now'].includes(op)) out({ ok: false, error: 'Usage: node tools/update.mjs check | now' }, false)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." }, false)
}
const res = await fetch(bridgeUrl('/local/update'), { method: 'POST', headers: { 'X-Local-Token': token, 'content-type': 'application/json' }, body: JSON.stringify({ op }) }).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
out(res.ok ? { ok: true, ...reply } : { ok: false, error: reply.error ?? `Refused (${res.status})` }, res.ok)
