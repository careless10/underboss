#!/usr/bin/env node
// Save this bridge's Gemini API key (used for the live voice calls).
//
//   node bin/set-gemini-key.mjs
//
// Get a free key at https://aistudio.google.com/apikey, then paste it here: typing is hidden,
// the key is checked with Google first, and it's written only to server/.env on this computer
// (readable by you alone). Run it in your own terminal, never paste the key into a chat.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = process.env.VB_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const envFile = path.join(root, 'server', '.env')

// From the setup page (bin/setup-page.mjs) the secret arrives on stdin instead of a prompt.
const readStdin = () =>
  new Promise((resolve) => {
    let s = ''
    process.stdin.on('data', (d) => (s += d)).on('end', () => resolve(s.trim()))
  })

const askHidden = (question) =>
  !process.stdin.isTTY ? readStdin() : new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    rl._writeToOutput = (s) => rl.output.write(s.startsWith(question) ? s : '')
    rl.question(question, (answer) => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer.trim())
    })
  })

const key = await askHidden('Gemini API key (hidden): ')
if (!/^[A-Za-z0-9_-]{30,}$/.test(key)) {
  console.error("That doesn't look like a Gemini key. Copy it again from https://aistudio.google.com/apikey")
  process.exit(1)
}

// One cheap call: list the models this key can use, and make sure a Live model is among them.
// Practice mode (--dry-run) skips it, so a made-up key can walk through the setup page.
const dryRun = process.argv.includes('--dry-run')
let res = { ok: true, json: async () => ({ models: [{ supportedGenerationMethods: ['bidiGenerateContent'] }] }) }
if (!dryRun) {
  try {
    res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': key } })
  } catch {
    console.error("Couldn't reach Google to check the key. Check the internet connection and try again.")
    process.exit(1)
  }
}
if (!res.ok) {
  console.error(`Google rejected the key (HTTP ${res.status}). Make a new one at https://aistudio.google.com/apikey`)
  process.exit(1)
}
const { models = [] } = await res.json()
const live = models.some((m) => (m.supportedGenerationMethods ?? []).includes('bidiGenerateContent'))

const lines = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split('\n') : []
const i = lines.findIndex((l) => l.startsWith('GEMINI_API_KEY='))
if (i >= 0) lines[i] = `GEMINI_API_KEY=${key}`
else lines.push(`GEMINI_API_KEY=${key}`)
fs.mkdirSync(path.dirname(envFile), { recursive: true })
fs.writeFileSync(envFile, lines.join('\n').replace(/\n*$/, '\n'), { mode: 0o600 })
fs.chmodSync(envFile, 0o600)

console.log(`✓ Key works (${key.length} characters) and is saved in server/.env.`)
if (!live) console.log('Note: this key has no live-voice model listed yet. Calls may fail until Google enables it for your account.')
console.log('Restart the bridge to use it.')
