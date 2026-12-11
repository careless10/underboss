#!/usr/bin/env node
// First-time settings for a new bridge (used by the voice-setup skill).
//
//   node bin/setup.mjs --origin https://ali-voice.menawer.com
//
//   node bin/setup.mjs --origin https://voice-dev.menawer.com --port 3346 --app dev
//
// Writes server/.env with everything the bridge needs except the Gemini key (that's
// bin/set-gemini-key.mjs, typed by the owner) and pairing a phone (bin/pair.mjs). Settings that are
// already there are kept as they are, except the ones an invite decides (address, port, app). Only
// setting names are printed, never values.
//
// --port: the port the invite's tunnel sends traffic to (default 3333).
// --name: the person's first name, from their Underboss invite (VOICE_USER_NAME: the voice and the coordinator
//   say it where they were written to say "Menawer"; server/app/services/user_name.ts).
// --app dev: the bridge is for the Voice Dev test app (com.uniqarn.voice.dev, scheme voicedev), with
//   its own coordinator name, so it can share a Mac with a normal Voice bridge.
// Set by the Voice plugin's manager: VOICE_LABEL (the service's name, for its log file) and
// VOICE_CLAUDE (Claude Code's command when it isn't on the PATH).
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = process.env.VB_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const envFile = path.join(root, 'server', '.env')

const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}

const origin = arg('--origin')?.replace(/\/+$/, '')
const port = arg('--port')
if (port && !/^\d{2,5}$/.test(port)) {
  console.error('--port must be a number')
  process.exit(1)
}
const app = arg('--app')
const name = (arg('--name') ?? '').normalize('NFC').trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, '').slice(0, 30)
if (app && app !== 'dev') {
  console.error('--app can only be dev')
  process.exit(1)
}
if (origin && !/^https:\/\/[^/\s]+$/.test(origin)) {
  console.error('--origin must look like https://name.example (no path)')
  process.exit(1)
}

let claude = process.env.VOICE_CLAUDE ?? ''
if (!claude) try {
  claude =
    process.platform === 'win32'
      ? execFileSync('where', ['claude'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim()
      : execFileSync('/bin/sh', ['-lc', 'command -v claude'], { encoding: 'utf8' }).trim()
} catch {}
if (!claude) {
  console.error('Claude Code (the claude command) was not found. Install it and sign in first.')
  process.exit(1)
}

const wanted = {
  NODE_ENV: 'production',
  TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
  LOG_LEVEL: 'info',
  HOST: '127.0.0.1',
  PORT: port ?? '3333',
  APP_KEY: randomBytes(32).toString('base64url'),
  PUBLIC_ORIGIN: origin ?? '',
  AUTH_SESSION_DAYS: '365',
  CLAUDE_BIN: claude,
  COORDINATOR_NAME: 'voice-coordinator',
  COORDINATOR_MODEL: 'haiku',
  // The service's log, which the app's debug sheet reads: ~/Library/Logs on a Mac, VOICE_HOME/logs on Windows (win-service.mjs).
  ...(process.env.VOICE_LABEL
    ? { VOICE_LOG_FILE: process.platform === 'win32' ? path.join(process.env.VOICE_HOME || path.join(os.homedir(), '.voice'), 'logs', `${process.env.VOICE_LABEL}.log`) : path.join(os.homedir(), 'Library', 'Logs', `${process.env.VOICE_LABEL}.log`) }
    : {}),
  ...(app === 'dev' ? { APNS_TOPIC: 'com.uniqarn.voice.dev', APP_SCHEME: 'voicedev', COORDINATOR_NAME: 'voice-coordinator-dev' } : {}),
  ...(/\p{L}/u.test(name) ? { VOICE_USER_NAME: name } : {}),
}
// What an invite decides replaces an older value; everything else already there is kept.
const decided = new Set([...(origin ? ['PUBLIC_ORIGIN'] : []), ...(port ? ['PORT'] : []), ...(app ? ['APNS_TOPIC', 'APP_SCHEME', 'COORDINATOR_NAME'] : []), 'VOICE_LOG_FILE', ...(process.env.VOICE_CLAUDE ? ['CLAUDE_BIN'] : []), ...(/\p{L}/u.test(name) ? ['VOICE_USER_NAME'] : [])])

const lines = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split('\n') : []
const has = (k) => lines.findIndex((l) => l.startsWith(`${k}=`))
const added = []
const updated = []
for (const [k, v] of Object.entries(wanted)) {
  const i = has(k)
  if (i < 0) {
    lines.push(`${k}=${v}`)
    added.push(k)
  } else if (decided.has(k) && lines[i] !== `${k}=${v}`) {
    lines[i] = `${k}=${v}` // the address can change (a new tunnel); everything else is kept
    updated.push(k)
  }
}
fs.mkdirSync(path.dirname(envFile), { recursive: true })
fs.writeFileSync(envFile, lines.join('\n').replace(/^\n+/, '').replace(/\n*$/, '\n'), { mode: 0o600 })
fs.chmodSync(envFile, 0o600)

console.log(`✓ server/.env ready.${added.length ? ` Added: ${added.join(', ')}.` : ''}${updated.length ? ` Updated: ${updated.join(', ')}.` : ''}`)
if (!origin && has('PUBLIC_ORIGIN') >= 0 && lines[has('PUBLIC_ORIGIN')] === 'PUBLIC_ORIGIN=') {
  console.log('Still needed: the public address. Run again with --origin https://…')
}
// The token local scripts and Claude Code's hooks show the bridge (`/local/*` routes): made once,
// readable by this Mac's user alone. Without it every hook and helper is refused.
const tokenFile = path.join(root, 'storage', 'local-token')
if (!fs.existsSync(tokenFile)) {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true })
  fs.writeFileSync(tokenFile, randomBytes(32).toString('base64url'), { mode: 0o600 })
  console.log('✓ local token made (storage/local-token)')
}

// The coordinator's instructions must name this folder and this coordinator (bin/localize.mjs).
execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'localize.mjs')], { stdio: 'inherit', env: { ...process.env, VB_ROOT: root } })
