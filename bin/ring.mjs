#!/usr/bin/env node
// Make the Voice app ring (the iOS incoming-call screen), to test calls from this computer:
//   node bin/ring.mjs "message to read out"
// or send a notification instead, also when notifications are off in Settings (the relay's credit warnings):
//   node bin/ring.mjs --notify "Title" "text"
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
const args = process.argv.slice(2)
const title = args[0] === '--notify' ? args.splice(0, 2)[1] : null
const text = args.join(' ') || 'Test call from your bridge. If you hear this, ringing works.'
const res = await fetch(bridgeUrl(title ? '/local/notify' : '/local/ring'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Local-Token': token },
  body: JSON.stringify(title ? { title, body: text, always: true } : { text }),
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
if (title) console.log(body.sent ? '✓ Notification sent.' : 'No phone can be notified yet: open the app once so it registers.')
else console.log(body.rang ? `✓ Ringing ${body.rang} device${body.rang > 1 ? 's' : ''}.` : 'No phone can ring yet: open the Voice app once so it registers.')
