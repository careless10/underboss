#!/usr/bin/env node
// For the voice coordinator on other people's copies: what this person has for email and calendar right now
// (server/app/services/connectors.ts): Claude's connectors, and MCP servers they set up themselves. When something is
// there that the coordinator doesn't have yet, the bridge restarts it after its reply, because Claude Code only reads
// these when it starts.
//
// Usage: node tools/connectors.mjs [use "<server name>"]     use: the person says it's that one, though its tools don't look like it
// Prints JSON: {"ok":true,"connectors":{"Gmail":"connected","Google Calendar":"not connected",…},"own":[{"name":"my-calendar","can":["calendar"]}],
//   "notWorking":[{"name":…,"why":"sign-in needed"}],"others":["blender"],"elsewhere":[{"name":…,"folder":…}],"claudeAccount":"…","restarting":["Gmail"]}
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
const [cmd, name] = process.argv.slice(2)
if (cmd && (cmd !== 'use' || !name)) out({ ok: false, error: 'Usage: node tools/connectors.mjs [use "<server name>"]' }, false)
const res = await fetch(bridgeUrl('/local/connectors'), { method: 'POST', headers: { 'X-Local-Token': token, 'content-type': 'application/json' }, body: JSON.stringify(name ? { use: name } : {}) }).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
out(res.ok ? { ok: true, ...reply } : { ok: false, error: reply.error ?? `Refused (${res.status})` }, res.ok)
