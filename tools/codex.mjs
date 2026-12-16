#!/usr/bin/env node
// For the voice coordinator: Codex, the optional add-on (server/app/services/codex_addon.ts). It runs the agent-bridge
// skill's own scripts (tools/agent-bridge); a closed thread is woken only after the person's yes.
//
// Usage: node tools/codex.mjs status | setup | off
//        node tools/codex.mjs list [words]
//        node tools/codex.mjs send "<thread name or id>" "<message>" [--write]
//        node tools/codex.mjs go <id from send>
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
const [op, ...rest] = process.argv.slice(2)
const write = rest.includes('--write')
const args = rest.filter((a) => a !== '--write')
const usage = 'Usage: node tools/codex.mjs status | setup | off | list [words] | send "<thread name or id>" "<message>" [--write] | go <id>'
if (!['status', 'setup', 'off', 'list', 'send', 'go'].includes(op)) out({ ok: false, error: usage }, false)
if (op === 'send' && (!args[0] || !args.slice(1).join(' ').trim())) out({ ok: false, error: usage }, false)
if (op === 'go' && !args[0]) out({ ok: false, error: usage }, false)
const body =
  op === 'list'
    ? { op, filter: args.join(' ') }
    : op === 'send'
      ? { op, thread: args[0], message: args.slice(1).join(' '), write }
      : op === 'go'
        ? { op, id: args[0] }
        : { op }
const res = await fetch(bridgeUrl('/local/codex'), {
  method: 'POST',
  headers: { 'X-Local-Token': token, 'content-type': 'application/json' },
  body: JSON.stringify(body),
}).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
out(res.ok ? { ok: true, ...reply } : { ok: false, error: reply.error ?? `Refused (${res.status})` }, res.ok)
