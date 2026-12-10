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

const plugin = Boolean(process.env.VOICE_HOME) && process.platform === 'darwin'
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
let invite
try {
  if (!code.startsWith('vbinv1.')) throw new Error()
  invite = JSON.parse(Buffer.from(code.slice('vbinv1.'.length), 'base64url').toString('utf8'))
  if (!/^https:\/\/[^/\s]+$/.test(invite.o) || typeof invite.t !== 'string' || invite.t.length < 50) throw new Error()
  if (invite.p !== undefined && !(Number.isInteger(invite.p) && invite.p > 1023 && invite.p < 65536)) throw new Error()
  if (invite.a !== undefined && invite.a !== 'dev') throw new Error()
} catch {
  console.error("That isn't a Voice invite code. Copy the whole code again (it starts with vbinv1.)")
  process.exit(1)
}

// Replace an earlier invite's tunnel service, then install this one. A cloudflared service
// that wasn't made from a token (the owner's own tunnel) is left alone: stop instead. The
// token goes to cloudflared as an argument and into its LaunchAgent; it's never shown.
const agent = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.cloudflare.cloudflared.plist')
if (!dryRun && plugin) {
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
const setupArgs = ['--origin', invite.o, ...(invite.p ? ['--port', String(invite.p)] : []), ...(invite.a ? ['--app', invite.a] : [])]
execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'setup.mjs'), ...setupArgs], { stdio: 'inherit', env: process.env })
console.log(dryRun ? `✓ Practice mode: invite code is valid for ${invite.o} (no tunnel started)` : `✓ Tunnel running. This bridge's address is ${invite.o}`)
if (!plugin) console.log('Restart the bridge to use it: node bin/install-service.mjs')
