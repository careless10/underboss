#!/usr/bin/env node
// Pair a phone (or a browser) with this bridge. There are no usernames or passwords: this
// shows a one-time code as a QR code (https://<bridge>/pair#<code>). Scanning it with the phone's
// camera opens the Voice app, which saves the address and signs in by itself. In a browser, type
// the same code on the sign-in page.
//
//   node bin/pair.mjs                      uses PUBLIC_ORIGIN from server/.env
//   node bin/pair.mjs --origin https://x   another address (e.g. a fresh tunnel)
//
// The code works once, for 10 minutes; a new run replaces it. Only its SHA-256 is saved, in
// storage/pairing.json (read by server/app/services/pairing.ts). Phones already paired stay
// signed in.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = process.env.VB_ROOT ?? path.resolve(here, '..')
const QRCode = createRequire(path.join(here, '..', 'server', 'package.json'))('qrcode')
const file = path.join(root, 'storage', 'pairing.json')
const MINUTES = 10

const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}

// Only the PUBLIC_ORIGIN line is read from .env; nothing else in it is touched or printed.
function envOrigin() {
  try {
    const line = fs.readFileSync(path.join(root, 'server', '.env'), 'utf8').split('\n').find((l) => l.startsWith('PUBLIC_ORIGIN='))
    return line?.slice('PUBLIC_ORIGIN='.length).trim().replace(/^["']|["']$/g, '')
  } catch {
    return undefined
  }
}

const origin = (arg('--origin') ?? envOrigin() ?? '').replace(/\/+$/, '')
if (!/^https:\/\/[^/\s]+$/.test(origin)) {
  console.error('No bridge address. Set PUBLIC_ORIGIN in server/.env or pass --origin https://your-address')
  process.exit(1)
}

// 4 groups of 5 from an unambiguous alphabet (~100 bits): easy to type if the camera can't scan.
const abc = 'abcdefghjkmnpqrstuvwxyz23456789'
const code = Array.from(randomBytes(20), (b) => abc[b % abc.length]).join('').match(/.{5}/g).join('-')
const hash = createHash('sha256').update(code.replace(/-/g, '')).digest('base64') // same normalisation as pairing.ts
fs.mkdirSync(path.dirname(file), { recursive: true })
fs.writeFileSync(file, JSON.stringify({ hash, expiresAt: Date.now() + MINUTES * 60_000 }), { mode: 0o600 })
fs.chmodSync(file, 0o600) // mode above only applies when the file is new

// An https link, so any phone camera can open it: it opens the Voice app directly (universal
// link, apple-app-site-association) or the bridge's /pair page, which offers the app or this
// browser. The code is in the fragment, so it never reaches the server's logs.
const link = `${origin}/pair#${code}`
if (process.argv.includes('--json')) {
  // For the setup page: it draws the QR code itself.
  const svg = await QRCode.toString(link, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' })
  console.log(JSON.stringify({ origin, code, link, svg, expiresAt: Date.now() + MINUTES * 60_000 }))
  process.exit(0)
}
// Shown as a local web page (inline SVG): terminal QR codes (block characters) get squashed by
// the font's line height and often won't scan, and every OS has a browser. Nothing is uploaded.
const svg = await QRCode.toString(link, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' })
const expires = Date.now() + MINUTES * 60_000
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair Voice</title><style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 -apple-system,system-ui,Segoe UI,sans-serif;background:#f5f5f7;color:#111}
@media (prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}.muted{color:#98989d!important}}
main{text-align:center;padding:24px;max-width:440px}.qr{background:#fff;border-radius:20px;padding:18px;width:min(340px,80vw);margin:20px auto}.qr svg{display:block;width:100%;height:auto}
h1{font-size:26px;margin:0}.muted{color:#6e6e73}code{font:600 20px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.04em}
.gone .qr,.gone code{opacity:.15;filter:blur(3px)}</style></head><body><main>
<h1>Pair the Voice app</h1><p class="muted">Scan with your phone camera, then tap <b>Open in Voice</b>.</p>
<div class="qr">${svg}</div>
<p class="muted">Or type this code on the sign-in screen:</p><p><code>${code}</code></p>
<p class="muted" id="left"></p></main><script>
const end=${expires};const t=()=>{const s=Math.max(0,Math.round((end-Date.now())/1000));
document.getElementById('left').textContent=s?'Works once · expires in '+Math.floor(s/60)+':'+String(s%60).padStart(2,'0'):'Expired. Run the pairing again for a new code.';
if(!s){document.body.classList.add('gone');clearInterval(i)}};const i=setInterval(t,1000);t()</script></body></html>`
const page = path.join(os.tmpdir(), `voice-pair-${randomBytes(6).toString('hex')}.html`)
fs.writeFileSync(page, html, { mode: 0o600 })
// Delete it when the code expires, from a small detached Node process (works on every OS).
spawn(process.execPath, ['-e', `setTimeout(() => require('fs').rmSync(${JSON.stringify(page)}, { force: true }), ${MINUTES * 60_000})`], {
  detached: true,
  stdio: 'ignore',
}).unref()
if (!process.argv.includes('--no-open')) {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [page]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', page]] : ['xdg-open', [page]]
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => console.log(`Open this page to scan: ${page}`)).unref()
}
console.log('\nThe QR code just opened in your browser. Scan it with your phone camera:')
console.log('it opens the Voice app and signs you in.\n')
console.log(`In a browser, open ${origin} and type:  ${code}`)
console.log(`Works once, for the next ${MINUTES} minutes. Don't share a screenshot of it.`)
