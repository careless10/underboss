#!/usr/bin/env node
// The "Voice Dev" test install (Menawer, 2026-12-09): a second bridge, coordinator and phone app on
// this Mac that never touch his real ones, for the plugin / productising work.
//
//   node bin/dev.mjs setup     first time: copy the code, make its .env, build, start the bridge
//   node bin/dev.mjs deploy    copy the current working tree to it, build, restart (no call check)
//   node bin/dev.mjs tunnel    its address https://voice-dev.menawer.com (Cloudflare tunnel + DNS);
//                              needs CLOUDFLARE_API_TOKEN, run it through ~/.claude/bin/op-mcp:
//                              CLOUDFLARE_API_TOKEN="op://AI-Agents/Cloudflare Tunnels/credential" ~/.claude/bin/op-mcp node bin/dev.mjs tunnel
//   node bin/dev.mjs pair      QR code to sign the Voice Dev app in to it
//   node bin/dev.mjs status    is it running, locally and through the tunnel
//   node bin/dev.mjs sync      copy the code only (bin/ship-ios.sh --dev uses it for mobile/)
//
// What is separate from his real setup:
//   folder     ~/Projects/voice-bridge-dev (VOICE_DEV_ROOT): its own storage/, server/.env, build
//   bridge     port 3346, LaunchAgent local.voice-bridge-dev, log ~/Library/Logs/local.voice-bridge-dev.log
//   address    https://voice-dev.menawer.com, LaunchAgent com.menawer.cloudflared-voice-dev
//   coordinator  voice-coordinator-dev, run in ~/Projects/voice-bridge-dev/coordinator
//   app        com.uniqarn.voice.dev "Voice Dev", scheme voicedev (mobile/app.config.js)
// Shared on purpose: the same keys (Gemini, OpenAI, APNs: his .env is copied once, values never
// printed), the same Claude sign-in and sessions, the same Mac.
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEV = process.env.VOICE_DEV_ROOT || path.join(os.homedir(), 'Projects', 'voice-bridge-dev')
const PORT = 3346
const HOST = 'voice-dev.menawer.com'
const ORIGIN = `https://${HOST}`
const LABEL = 'local.voice-bridge-dev'
const TUNNEL_LABEL = 'com.menawer.cloudflared-voice-dev'
const TUNNEL_NAME = 'voice-dev'
const TOKEN_FILE = path.join(os.homedir(), '.cloudflared', 'voice-dev.token')
const LOGS = path.join(os.homedir(), 'Library', 'Logs')
const COORDINATOR = 'voice-coordinator-dev'
// Lines the test bridge must have, whatever his .env says (the rest is copied from his once).
const IDENTITY = {
  PORT: String(PORT),
  PUBLIC_ORIGIN: ORIGIN,
  VOICE_DOMAIN: HOST,
  COORDINATOR_NAME: COORDINATOR,
  APNS_TOPIC: 'com.uniqarn.voice.dev',
  APP_SCHEME: 'voicedev',
  VOICE_LOG_FILE: path.join(LOGS, `${LABEL}.log`),
}

if (path.resolve(DEV) === SRC) throw new Error('VOICE_DEV_ROOT is the real repo: refusing.')
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts })
const say = (s) => console.log(`› ${s}`)

/** Copy the working tree's code (never storage, .env, builds or dependencies) into the dev folder. */
function sync() {
  fs.mkdirSync(DEV, { recursive: true })
  const ex = ['.git', '.staging', 'storage', 'server/.env', 'server/build', 'server/public', 'node_modules', 'mobile/ios', 'mobile/.expo', '/ios', 'archive', 'eval', 'design', 'e2e/out', '__pycache__', '*.orig', '.DS_Store']
  sh('rsync', ['-a', '--delete', ...ex.flatMap((e) => ['--exclude', e]), `${SRC}/`, `${DEV}/`])
  // Dependencies: an APFS clone of his (instant, copy-on-write), again only when the lock file changed.
  for (const dir of ['server', 'web', 'mobile']) {
    const from = path.join(SRC, dir, 'node_modules')
    const to = path.join(DEV, dir, 'node_modules')
    const stamp = path.join(to, '.voice-dev-lock')
    const lock = fs.readFileSync(path.join(SRC, dir, 'package-lock.json'), 'utf8')
    if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === lock) continue
    say(`dependencies for ${dir}/ (clone)`)
    fs.rmSync(to, { recursive: true, force: true })
    sh('cp', ['-cR', from, to])
    fs.writeFileSync(stamp, lock)
  }
  // The coordinator's instructions name the real repo's paths and the real coordinator; the copy
  // must point at its own tools and answer to its own name (a session's reply to "voice-coordinator"
  // would otherwise go to his real one).
  const md = path.join(DEV, 'coordinator', 'VOICE_COORDINATOR.md')
  const text = fs
    .readFileSync(md, 'utf8')
    .replaceAll(`${SRC}/`, `${DEV}/`)
    .replace(/voice-coordinator(?!-dev)/g, COORDINATOR)
  fs.writeFileSync(md, text)
  // The speech models (Smart Turn, Silero VAD) are files, not his data: share them.
  const models = path.join(SRC, 'storage', 'models')
  const devModels = path.join(DEV, 'storage', 'models')
  if (fs.existsSync(models) && !fs.existsSync(devModels)) {
    fs.mkdirSync(path.dirname(devModels), { recursive: true })
    sh('cp', ['-cR', models, devModels])
  }
  say(`code copied to ${DEV}`)
}

/** server/.env for the test bridge: his settings and keys, with its own identity and sign-in key. */
function writeEnv() {
  const file = path.join(DEV, 'server', '.env')
  let lines
  if (fs.existsSync(file)) {
    lines = fs.readFileSync(file, 'utf8').split('\n')
  } else {
    lines = fs.readFileSync(path.join(SRC, 'server', '.env'), 'utf8').split('\n')
    // Its own key for sign-in cookies, so the two bridges' sign-ins can never be mixed.
    lines = lines.filter((l) => !l.startsWith('APP_KEY='))
    lines.push(`APP_KEY=${crypto.randomBytes(32).toString('base64url')}`)
  }
  for (const [k, v] of Object.entries(IDENTITY)) {
    const i = lines.findIndex((l) => l.startsWith(`${k}=`))
    if (i >= 0) lines[i] = `${k}=${v}`
    else lines.push(`${k}=${v}`)
  }
  if (!lines.some((l) => l.startsWith('# Voice Dev'))) lines.unshift('# Voice Dev test bridge (bin/dev.mjs). Copied from his server/.env on first setup; identity lines are set by the script.')
  fs.writeFileSync(file, lines.join('\n').replace(/\n*$/, '\n'), { mode: 0o600 })
  fs.chmodSync(file, 0o600)
  say(`${file} ready (${Object.keys(IDENTITY).join(', ')} set; values from his .env not shown)`)
}

function deploy() {
  // His real bridge's script, run inside the copy: it builds there and restarts only LABEL.
  sh('sh', [path.join(DEV, 'bin', 'deploy-when-idle.sh'), '--now'], { env: { ...process.env, VOICE_LABEL: LABEL } })
}

function installService() {
  sh('sh', [path.join(DEV, 'bin', 'install-launchd.sh')], { env: { ...process.env, VOICE_LABEL: LABEL } })
}

async function health(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'manual' })
    return `${r.status} ${(await r.text()).slice(0, 80).replace(/\s+/g, ' ')}`
  } catch (e) {
    return `unreachable (${e.cause?.code ?? e.message})`
  }
}

async function waitHealthy() {
  for (let i = 0; i < 40; i++) {
    const h = await health(`http://127.0.0.1:${PORT}/healthz`)
    if (h.startsWith('200')) return h
    await new Promise((r) => setTimeout(r, 1500))
  }
  return health(`http://127.0.0.1:${PORT}/healthz`)
}

async function tunnel() {
  const raw = process.env.CLOUDFLARE_API_TOKEN ?? ''
  const token = raw.match(/Bearer\s+([A-Za-z0-9_-]{30,})/)?.[1] ?? raw.trim()
  if (!token) throw new Error('CLOUDFLARE_API_TOKEN is not set: run it through ~/.claude/bin/op-mcp (see the top of this file).')
  const cf = async (method, p, body) => {
    const res = await fetch(`https://api.cloudflare.com/client/v4${p}`, {
      method,
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    const json = await res.json().catch(() => ({}))
    if (!json.success) throw new Error(`${method} ${p.split('?')[0]} failed (${(json.errors ?? []).map((e) => `${e.code}: ${e.message}`).join('; ') || `HTTP ${res.status}`})`)
    return json.result
  }
  const zoneName = HOST.split('.').slice(-2).join('.')
  const [zone] = await cf('GET', `/zones?name=${zoneName}`)
  if (!zone) throw new Error(`The token can't see the zone ${zoneName}.`)
  const account = zone.account.id
  const existing = (await cf('GET', `/accounts/${account}/cfd_tunnel?is_deleted=false&name=${TUNNEL_NAME}`)).find((t) => t.name === TUNNEL_NAME)
  const t = existing ?? (await cf('POST', `/accounts/${account}/cfd_tunnel`, { name: TUNNEL_NAME, config_src: 'cloudflare' }))
  await cf('PUT', `/accounts/${account}/cfd_tunnel/${t.id}/configurations`, {
    config: { ingress: [{ hostname: HOST, service: `http://127.0.0.1:${PORT}` }, { service: 'http_status:404' }] },
  })
  const [record] = await cf('GET', `/zones/${zone.id}/dns_records?type=CNAME&name=${HOST}`)
  const dns = { type: 'CNAME', name: HOST, content: `${t.id}.cfargotunnel.com`, proxied: true, comment: 'Voice Dev test bridge (voice-bridge/bin/dev.mjs)' }
  if (record) await cf('PUT', `/zones/${zone.id}/dns_records/${record.id}`, dns)
  else await cf('POST', `/zones/${zone.id}/dns_records`, dns)
  // The tunnel's token goes into a file only this user can read; it's never printed.
  const tunnelToken = await cf('GET', `/accounts/${account}/cfd_tunnel/${t.id}/token`)
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true })
  fs.writeFileSync(TOKEN_FILE, String(tunnelToken), { mode: 0o600 })
  fs.chmodSync(TOKEN_FILE, 0o600)
  say(`tunnel ${TUNNEL_NAME} ${existing ? 'reused' : 'created'}, ${HOST} → 127.0.0.1:${PORT}`)

  const cloudflared = spawnSync('/bin/sh', ['-lc', 'command -v cloudflared'], { encoding: 'utf8' }).stdout.trim() || '/usr/local/bin/cloudflared'
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${TUNNEL_LABEL}.plist`)
  const log = path.join(LOGS, 'cloudflared-voice-dev.log')
  const args = [cloudflared, 'tunnel', '--no-autoupdate', 'run', '--token-file', TOKEN_FILE]
  fs.writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${TUNNEL_LABEL}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`
  )
  const uid = process.getuid()
  spawnSync('launchctl', ['bootout', `gui/${uid}/${TUNNEL_LABEL}`], { stdio: 'ignore' })
  // launchd sometimes answers a fresh bootstrap with "5: Input/output error" and takes it a second
  // later (2026-12-09, the first setup): try three times.
  for (let i = 1; ; i++) {
    if (spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: 'inherit' }).status === 0) break
    if (i === 3) throw new Error(`launchctl bootstrap ${plist} failed`)
    await new Promise((r) => setTimeout(r, 1500))
  }
  say(`${TUNNEL_LABEL} loaded (log: ${log})`)
}

async function status() {
  console.log(`folder     ${DEV}${fs.existsSync(DEV) ? '' : ' (not set up)'}`)
  console.log(`bridge     http://127.0.0.1:${PORT}/healthz → ${await health(`http://127.0.0.1:${PORT}/healthz`)}`)
  console.log(`address    ${ORIGIN}/healthz → ${await health(`${ORIGIN}/healthz`)}`)
  const list = spawnSync('launchctl', ['list'], { encoding: 'utf8' }).stdout
  for (const l of [LABEL, TUNNEL_LABEL]) console.log(`agent      ${l}: ${list.split('\n').find((x) => x.endsWith(`\t${l}`))?.split('\t').slice(0, 2).join(' / ') ?? 'not loaded'} (pid / last exit)`)
}

const cmd = process.argv[2]
if (cmd === 'sync') sync()
else if (cmd === 'setup') {
  sync()
  writeEnv()
  deploy()
  installService()
  say(`healthz: ${await waitHealthy()}`)
} else if (cmd === 'deploy') {
  sync()
  writeEnv()
  deploy()
} else if (cmd === 'tunnel') await tunnel()
else if (cmd === 'pair') sh('node', [path.join(DEV, 'bin', 'pair.mjs')])
else if (cmd === 'status') await status()
else {
  console.error('Usage: node bin/dev.mjs setup | deploy | tunnel | pair | status | sync')
  process.exit(1)
}
