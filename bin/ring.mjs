#!/usr/bin/env node
// Make the Voice app ring (the iOS incoming-call screen), to test calls from this computer:
//   node bin/ring.mjs "message to read out"
// Only works on the bridge's own computer: it uses storage/local-token (created here on first
// use, readable by you alone) and the bridge refuses the request from anywhere else.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from './port.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const file = path.join(root, 'storage', 'local-token')
if (!fs.existsSync(file)) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, randomBytes(32).toString('base64url'), { mode: 0o600 })
}
const token = fs.readFileSync(file, 'utf8').trim()
const text = process.argv.slice(2).join(' ') || 'Test call from your bridge. If you hear this, ringing works.'
const res = await fetch(bridgeUrl('/local/ring'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Local-Token': token },
  body: JSON.stringify({ text }),
}).catch(() => null)
if (!res) {
  console.error("The bridge isn't running on this computer.")
  process.exit(1)
}
const body = await res.json().catch(() => ({}))
if (!res.ok) {
  console.error(`Refused (${res.status}): ${body.error ?? ''}`)
  process.exit(1)
}
console.log(body.rang ? `✓ Ringing ${body.rang} device${body.rang > 1 ? 's' : ''}.` : 'No phone can ring yet: open the Voice app once so it registers.')
