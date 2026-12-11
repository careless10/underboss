#!/usr/bin/env node
// Use the invite code a friend sent you (made with their `node bin/invite.mjs <you>`): it gives
// this bridge its public address and starts the Cloudflare tunnel to it, as a background
// service that starts at login. No domain or Cloudflare account needed.
//
//   node bin/join.mjs
//
// Paste the code when asked (typing is hidden). Run it in your own terminal; the code is a
// secret and is never printed. An invite can also say the port its tunnel sends to (p) and the
// app it's for (a: "dev" for the Voice Dev test app).
//
// Run by the Voice plugin (VOICE_HOME set, macOS): the tunnel gets its own LaunchAgent
// (VOICE_TUNNEL_LABEL, default app.voice.tunnel) reading the token from VOICE_HOME/tunnel.token
// (readable by you alone), with Voice's own cloudflared (VOICE_CLOUDFLARED), instead of
// cloudflared's single system-wide service, so it never replaces another tunnel on this Mac. Needs cloudflared (Mac: brew install cloudflared, Windows:
// winget install --id Cloudflare.cloudflared).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = process.env.VB_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dryRun = process.argv.includes('--dry-run') // practice mode: check the code, don't start a tunnel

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

// Windows too since 2026-12-11: the tunnel then runs under bin/win-service.mjs instead of a LaunchAgent.
const plugin = Boolean(process.env.VOICE_HOME) && (process.platform === 'darwin' || process.platform === 'win32')
let cloudflared = process.env.VOICE_CLOUDFLARED ?? ''
if (!cloudflared) try {
  cloudflared =
    process.platform === 'win32'
      ? execFileSync('where', ['cloudflared'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim()
      : execFileSync('/bin/sh', ['-lc', 'command -v cloudflared'], { encoding: 'utf8' }).trim()
} catch {}
if (!cloudflared && !dryRun) {
  const how = process.platform === 'win32' ? 'winget install --id Cloudflare.cloudflared' : 'brew install cloudflared'
  console.error(`cloudflared is not installed. Run: ${how}   then try again.`)
  process.exit(1)
}

const code = await askHidden('Invite code (hidden): ')

// An Underboss invite code from underbossai.com (K7P-4QX, or its /go/ or /i/ link; 2026-12-11): redeem it for this
// computer, keep the account's token (readable by this user only), and ask the server for this computer's own
// address, <name>.underbossai.com, a Cloudflare tunnel to the port the bridge will use. Then it's an invite like any.
const UB_URL = (process.env.UNDERBOSS_URL || 'https://underbossai.com').replace(/\/+$/, '')
const CODE = '[23456789ABCDEFGHJKMNPQRSTVWXYZ]'
const short = code.match(new RegExp(`(?:^|/(?:go|i)/)(${CODE}{3})-?(${CODE}{3})/?$`, 'i'))
const fromUnderboss = async (raw) => {
  const home = process.env.VOICE_HOME || path.join(root, 'storage')
  fs.mkdirSync(home, { recursive: true })
  const secretFile = (name) => path.join(home, name)
  const idFile = secretFile('install-id')
  if (!fs.existsSync(idFile)) fs.writeFileSync(idFile, (await import('node:crypto')).randomBytes(16).toString('hex'), { mode: 0o600 })
  const installId = fs.readFileSync(idFile, 'utf8').trim()
  const call = async (p, body, token) => {
    const res = await fetch(UB_URL + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }).catch(() => null)
    if (!res) throw new Error(`Couldn't reach ${UB_URL}. Check the internet connection and try again.`)
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }
  const tokenFile = secretFile('underboss.token')
  const r = await call('/api/redeem', { code: raw.toUpperCase(), installId, computer: process.platform === 'win32' ? 'windows' : 'mac' })
  let token = r.body.token
  if (!token && r.body.error === 'used' && fs.existsSync(tokenFile)) token = fs.readFileSync(tokenFile, 'utf8').trim() // this computer used it before
  if (!token) {
    const why = {
      unknown: "That code isn't known. Check it on your invite page (it looks like K7P-4QX).",
      used: 'That invite was already used. Ask for a new one.',
      expired: 'That invite has expired. Ask for a new one.',
      revoked: 'That invite was cancelled. Ask for a new one.',
      inviter_inactive: "The person who invited you can't invite anyone right now.",
      too_many_tries: 'Too many tries from this network. Wait ten minutes and try again.',
    }[r.body.error]
    throw new Error(why ?? `The invite didn't work (${r.status}).`)
  }
  fs.writeFileSync(tokenFile, token, { mode: 0o600 })
  fs.chmodSync(tokenFile, 0o600)

  // The bridge's port: the one it already has, else the first free one from 3333.
  const envFile = path.join(root, 'server', '.env')
  const had = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').match(/^PORT=(\d+)/m)?.[1] : null
  const net = await import('node:net')
  const free = (p) => new Promise((ok) => { const s = net.createServer().once('error', () => ok(false)).listen(p, '127.0.0.1', () => s.close(() => ok(true))) })
  let port = had ? Number(had) : null
  for (let p = 3333; !port && p < 3400; p++) if (await free(p)) port = p
  if (!port) throw new Error('No free port between 3333 and 3399 on this computer.')

  const a = await call('/api/me/address', { port }, token)
  if (!a.body.tunnelToken) throw new Error(a.status === 503 ? "Underboss can't make addresses right now. Try again later." : "Making this computer's address failed. Try again in a minute.")
  // Voice credit (2026-12-11): this computer's token for the Underboss relay (relay.underbossai.com), which holds the
  // Gemini and OpenAI keys and bills the account's prepaid credit. Used only when the relay can serve Gemini now;
  // otherwise the setup page asks for their own key, as before. A new token replaces this account's previous one.
  let voice = { off: 'unavailable' }
  try {
    const v = await call('/api/me/voice', { label: process.platform === 'win32' ? 'windows' : 'mac' }, token)
    const ok = /^https:\/\/[^/\s]+$/.test(v.body.relayUrl ?? '') && /^vbr1_[A-Za-z0-9_-]{20,200}$/.test(v.body.token ?? '')
    if (ok && v.body.ready?.gemini) voice = { url: v.body.relayUrl, token: v.body.token, balance: v.body.balance, minutes: v.body.minutesLeft }
    else if (ok) voice = { off: 'not_ready' }
  } catch {}
  // Their name as the invite has it ('Friend' when nobody typed one): the prompts use it instead of "Menawer".
  const n = typeof r.body.account?.name === 'string' && r.body.account.name !== 'Friend' ? r.body.account.name : null
  return { o: a.body.origin, t: a.body.tunnelToken, p: port, voice, n }
}

// The relay lines in server/.env (readable by this user only), as bin/set-relay.mjs writes them.
function writeRelay(url, relayToken) {
  const envFile = path.join(root, 'server', '.env')
  const keys = ['VOICE_RELAY_URL', 'VOICE_RELAY_TOKEN']
  const lines = (fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split('\n') : []).filter((l) => !keys.some((k) => l.startsWith(`${k}=`)))
  lines.push(`VOICE_RELAY_URL=${url}`, `VOICE_RELAY_TOKEN=${relayToken}`)
  fs.writeFileSync(envFile, lines.join('\n').replace(/\n*$/, '\n'), { mode: 0o600 })
  fs.chmodSync(envFile, 0o600)
}

let invite
if (short && dryRun) invite = { o: 'https://practice.underbossai.com', t: 'practice-'.repeat(8), p: 3333 } // never uses up a real invite
else if (short) {
  try {
    invite = await fromUnderboss(short[1] + short[2])
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}
try {
  if (!invite) {
    if (!code.startsWith('vbinv1.')) throw new Error()
    invite = JSON.parse(Buffer.from(code.slice('vbinv1.'.length), 'base64url').toString('utf8'))
  }
  if (!/^https:\/\/[^/\s]+$/.test(invite.o) || typeof invite.t !== 'string' || invite.t.length < 50) throw new Error()
  if (invite.p !== undefined && !(Number.isInteger(invite.p) && invite.p > 1023 && invite.p < 65536)) throw new Error()
  if (invite.a !== undefined && invite.a !== 'dev') throw new Error()
} catch {
  console.error(short ? "The address Underboss sent back didn't look right. Try again in a minute." : "That isn't an Underboss invite code. It looks like K7P-4QX (from your invite page).")
  process.exit(1)
}

// Replace an earlier invite's tunnel service, then install this one. A cloudflared service
// that wasn't made from a token (the owner's own tunnel) is left alone: stop instead. The
// token goes to cloudflared as an argument and into its LaunchAgent; it's never shown.
const agent = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.cloudflare.cloudflared.plist')
if (!dryRun && plugin && process.platform === 'win32') {
  // Windows (the plugin): the token in VOICE_HOME/tunnel.token (in the user's own profile), cloudflared run by a
  // supervisor that starts at sign-in and restarts it if it stops (bin/win-service.mjs, no admin).
  const label = process.env.VOICE_TUNNEL_LABEL || 'app.voice.tunnel'
  const tokenFile = path.join(process.env.VOICE_HOME, 'tunnel.token')
  fs.mkdirSync(process.env.VOICE_HOME, { recursive: true })
  fs.writeFileSync(tokenFile, invite.t, { mode: 0o600 })
  const svc = await import('./win-service.mjs')
  svc.install(label, cloudflared, ['tunnel', '--no-autoupdate', 'run', '--token-file', tokenFile], { cwd: process.env.VOICE_HOME })
} else if (!dryRun && plugin) {
  const label = process.env.VOICE_TUNNEL_LABEL || 'app.voice.tunnel'
  const tokenFile = path.join(process.env.VOICE_HOME, 'tunnel.token')
  fs.mkdirSync(process.env.VOICE_HOME, { recursive: true })
  fs.writeFileSync(tokenFile, invite.t, { mode: 0o600 })
  fs.chmodSync(tokenFile, 0o600)
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`)
  const log = path.join(os.homedir(), 'Library', 'Logs', `${label}.log`)
  const xml = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const args = [cloudflared, 'tunnel', '--no-autoupdate', 'run', '--token-file', tokenFile].map((a) => `<string>${xml(a)}</string>`).join('')
  fs.mkdirSync(path.dirname(plist), { recursive: true })
  fs.writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`
  )
  const target = `gui/${process.getuid()}`
  try {
    execFileSync('launchctl', ['bootout', `${target}/${label}`], { stdio: 'ignore' })
  } catch {}
  // launchd sometimes answers "Input/output error" right after a bootout; it works a moment later.
  let started = false
  for (let i = 0; i < 4 && !started; i++) {
    try {
      execFileSync('launchctl', ['bootstrap', target, plist], { stdio: 'ignore' })
      started = true
    } catch {
      await new Promise((r) => setTimeout(r, 1500))
    }
  }
  if (!started) {
    console.error(`Starting the tunnel service failed (launchctl bootstrap ${label}).`)
    process.exit(1)
  }
} else if (!dryRun && process.platform === 'darwin' && fs.existsSync(agent) && !fs.readFileSync(agent, 'utf8').includes('--token')) {
  console.error('This Mac already runs its own Cloudflare tunnel service, so join.mjs stops to avoid replacing it.')
  process.exit(1)
}
if (!dryRun && !plugin && process.platform === 'win32') {
  // Windows: cloudflared's own service install needs admin, so use a hidden starter in the
  // Startup folder (like bin/install-service.mjs). The token stays in the user's own profile.
  const startup = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
  const vbs = path.join(startup, 'Voice Tunnel.vbs')
  fs.writeFileSync(vbs, `CreateObject("WScript.Shell").Run """${cloudflared}"" tunnel --no-autoupdate run --token ${invite.t}", 0, False\r\n`)
  execFileSync('wscript', [vbs], { stdio: 'ignore' })
} else if (!dryRun && !plugin) {
  try {
    execFileSync(cloudflared, ['service', 'uninstall'], { stdio: 'ignore' })
  } catch {}
  try {
    execFileSync(cloudflared, ['service', 'install', invite.t], { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (e) {
    console.error('Starting the tunnel failed:', String(e.stderr ?? e.message).replaceAll(invite.t, '<token>').trim())
    process.exit(1)
  }
}
const setupArgs = ['--origin', invite.o, ...(invite.p ? ['--port', String(invite.p)] : []), ...(invite.a ? ['--app', invite.a] : []), ...(typeof invite.n === 'string' && invite.n ? ['--name', invite.n] : [])]
execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'setup.mjs'), ...setupArgs], { stdio: 'inherit', env: process.env })
console.log(dryRun ? `✓ Practice mode: invite code is valid for ${invite.o} (no tunnel started)` : `✓ Tunnel running. This bridge's address is ${invite.o}`)
if (invite.voice?.token && !dryRun) {
  writeRelay(invite.voice.url, invite.voice.token)
  console.log(`✓ Voice included: ${invite.voice.balance} of voice credit (about ${invite.voice.minutes} minutes of talking). No Gemini key needed.`)
} else if (invite.voice?.off === 'not_ready') console.log("Voice credit isn't switched on yet on the Underboss server: paste your own Gemini key on the setup page for now.")
if (!plugin) console.log('Restart the bridge to use it: node bin/install-service.mjs')
