#!/usr/bin/env node
// For the voice coordinator: the person's OpenAI Codex agents (threads), next to the Claude sessions
// (server/app/services/codex_agents.ts). Sending is refused unless the person themselves is being answered.
//
// Usage: node tools/codex-agents.mjs list
//        node tools/codex-agents.mjs last "<its name>" [--count 3] [--chars 3000]
//        node tools/codex-agents.mjs send "<its name>" "<their words>" [--write]
//        node tools/codex-agents.mjs new "<short name>" "<what they want done>" [--folder "<full path>"] [--write] [--create] [--protected-ok]
// Prints one JSON line. list: {"agents":[{"name","open","working","project"}],"others":[{"name","project","lastUsed"}]}
//   (others: their idle threads; send wakes one by its name)
//   last: {"found":true,"name","working","doing","answers":[{"text","at"}]} (newest last; reads only, sends nothing) | {"found":false,"hint"}
//   send: {"sent":true,"via":"queue"|"turn","name","hint"} | {"sent":false,"notFound":true,"hint"} | {"error":"…"}
//   new: {"started":true,"name","folder","newFolder","mode","hint"} | {"started":false,"taken"|"protectedFolder"|"noFolder":…,"hint"}
// --write lets it change files and run commands (asked on the phone); without it, it only reads.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o, ok = true) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(ok ? 0 : 1)
}
const usage = () => out({ ok: false, error: 'Usage: codex-agents.mjs list | last "<its name>" [--count 3] [--chars 3000] | send "<its name>" "<their words>" [--write] | new "<short name>" "<what they want done>" [--folder "<full path>"] [--write] [--create] [--protected-ok]' }, false)
const args = process.argv.slice(2)
const op = args.shift()
const body = { op }
if (op === 'last') {
  const rest = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--count') body.count = Number(args[++i])
    else if (args[i] === '--chars') body.chars = Number(args[++i])
    else rest.push(args[i])
  }
  if (rest.length !== 1) usage()
  body.name = rest[0]
} else if (op === 'send') {
  const write = args.includes('--write')
  const rest = args.filter((a) => a !== '--write')
  if (rest.length !== 2) usage()
  ;[body.name, body.text] = rest
  body.write = write
} else if (op === 'new') {
  const flags = new Set(['--write', '--create', '--protected-ok'])
  const rest = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--folder') body.folder = args[++i]
    else if (flags.has(args[i])) body[{ '--write': 'write', '--create': 'create', '--protected-ok': 'protectedOk' }[args[i]]] = true
    else rest.push(args[i])
  }
  if (rest.length !== 2 || body.folder === undefined && args.includes('--folder')) usage()
  ;[body.name, body.text] = rest
} else if (op !== 'list') usage()
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." }, false)
}
const res = await fetch(bridgeUrl('/local/codex-agents'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Local-Token': token },
  body: JSON.stringify(body),
}).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const data = await res.json().catch(() => ({}))
out(data, res.ok)
