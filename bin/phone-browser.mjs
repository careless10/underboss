#!/usr/bin/env node
// Drive the browser inside the Voice app on Menawer's phone, during a call or while Fake real-time
// runs (since 2026-12-01). For web requests he made by voice (relayed by voice-coordinator); direct
// requests use Claude in Chrome instead.
//   node bin/phone-browser.mjs open digitalocean.com
//   node bin/phone-browser.mjs read
//   node bin/phone-browser.mjs click 12        (a number from the last read)
//   node bin/phone-browser.mjs scroll down|up
//   node bin/phone-browser.mjs back | close
// Prints what the page shows. Exit 2: neither a call nor Fake real-time is running in the iPhone app (use Chrome, and say so).
// Only works on the bridge's own computer (storage/local-token, readable by this user alone).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from './port.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const [action, arg] = process.argv.slice(2)
if (!['open', 'read', 'click', 'scroll', 'back', 'close'].includes(action ?? '')) {
  console.error('Usage: phone-browser.mjs open <url> | read | click <n> | scroll down|up | back | close')
  process.exit(64)
}
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  console.error('No storage/local-token yet: run `node bin/ring.mjs` once, or ask the person this computer belongs to.')
  process.exit(1)
}
const body = { action, url: action === 'open' ? arg : undefined, target: action === 'click' ? arg : undefined, direction: action === 'scroll' ? arg || 'down' : undefined }
const res = await fetch(bridgeUrl('/local/browser'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Local-Token': token },
  body: JSON.stringify(body),
}).catch(() => null)
if (!res) {
  console.error("The Voice bridge isn't running on this computer.")
  process.exit(1)
}
const out = await res.json().catch(() => ({}))
if (res.status === 409) {
  console.error(out.error ?? 'No call is open.')
  process.exit(2)
}
if (!res.ok) {
  console.error(`Refused (${res.status}): ${out.error ?? ''}`)
  process.exit(1)
}
console.log(out.result)
