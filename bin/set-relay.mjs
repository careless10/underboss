#!/usr/bin/env node
// Link this bridge to a paid Dhai Voice account (docs/relay-billing-plan.md 1.2): its voice calls
// then go through the relay, which holds the Gemini and OpenAI keys and meters them, instead of
// this bridge's own keys.
//
//   node bin/set-relay.mjs <relay address>     e.g. http://127.0.0.1:3397 (v1, local)
//   node bin/set-relay.mjs --remove            back to this bridge's own keys
//
// It asks for the one-time account code from the account page (or `relay admin link-code`; typing
// is hidden, or it arrives on stdin from the setup page), trades it with the relay for this
// computer's token, and writes VOICE_RELAY_URL and VOICE_RELAY_TOKEN to server/.env (readable by
// you alone). The token is never printed. Restart the bridge to use it.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = process.env.VB_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const envFile = path.join(root, 'server', '.env')
const KEYS = ['VOICE_RELAY_URL', 'VOICE_RELAY_TOKEN']

function writeEnv(values) {
  const lines = (fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split('\n') : []).filter((l) => !KEYS.some((k) => l.startsWith(`${k}=`)))
  for (const [k, v] of Object.entries(values)) lines.push(`${k}=${v}`)
  fs.mkdirSync(path.dirname(envFile), { recursive: true })
  fs.writeFileSync(envFile, lines.join('\n').replace(/\n*$/, '\n'), { mode: 0o600 })
  fs.chmodSync(envFile, 0o600)
}

if (process.argv.includes('--remove')) {
  writeEnv({})
  console.log('✓ Unlinked: this bridge uses its own Gemini and OpenAI keys again. Restart the bridge to apply it.')
  process.exit(0)
}

const url = (process.argv[2] ?? '').trim().replace(/\/+$/, '')
if (!/^https?:\/\/[^/\s]+$/.test(url)) {
  console.error('Give the relay address, e.g. node bin/set-relay.mjs https://relay.mydhai.com')
  process.exit(1)
}

// From the setup page the code arrives on stdin instead of a prompt.
const readStdin = () =>
  new Promise((resolve) => {
    let s = ''
    process.stdin.on('data', (d) => (s += d)).on('end', () => resolve(s.trim()))
  })
const askHidden = (question) =>
  !process.stdin.isTTY
    ? readStdin()
    : new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
        rl._writeToOutput = (s) => rl.output.write(s.startsWith(question) ? s : '')
        rl.question(question, (answer) => {
          rl.close()
          process.stdout.write('\n')
          resolve(answer.trim())
        })
      })

const code = (await askHidden('Account code (hidden): ')).replace(/\s+/g, '')
if (!/^[A-Za-z0-9_-]{4,64}$/.test(code)) {
  console.error("That doesn't look like an account code. Copy it again from your account page.")
  process.exit(1)
}

let res
try {
  res = await fetch(`${url}/v1/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(15_000) })
} catch {
  console.error(`Couldn't reach the relay at ${url}. Check the address and the internet connection.`)
  process.exit(1)
}
const body = await res.json().catch(() => ({}))
if (!res.ok || typeof body.token !== 'string' || !body.token.startsWith('vbr1_')) {
  console.error(`The relay refused the code (HTTP ${res.status}${body.error ? `: ${body.error}` : ''}). Codes work once, for 10 minutes: make a new one.`)
  process.exit(1)
}
writeEnv({ VOICE_RELAY_URL: url, VOICE_RELAY_TOKEN: body.token })
console.log(`✓ Linked to ${url}${body.accountId ? ` (account ${String(body.accountId).slice(0, 8)}…)` : ''}. Saved in server/.env; the token isn't shown.`)
console.log('Restart the bridge to use it. To go back to your own keys: node bin/set-relay.mjs --remove')
