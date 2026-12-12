#!/usr/bin/env node
// For the voice coordinator on other people's copies: which of Gmail, Google Calendar and Outlook are connected in
// their Claude account right now (server/app/services/connectors.ts). When one was just connected, the bridge restarts
// the coordinator after its reply, because Claude Code only reads the account's connectors when it starts.
//
// Usage: node tools/connectors.mjs
// Prints JSON: {"ok":true,"gmail":"connected","calendar":"not connected","microsoft":"sign-in needed","restarting":["Gmail"]}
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
const res = await fetch(bridgeUrl('/local/connectors'), { method: 'POST', headers: { 'X-Local-Token': token } }).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
out(res.ok ? { ok: true, ...reply } : { ok: false, error: reply.error ?? `Refused (${res.status})` }, res.ok)
