#!/usr/bin/env node
// The friend-facing setup page: invite code → Gemini key → QR code, in a browser instead of a
// terminal, so it works the same in the Claude Code desktop app's browser panel, on Mac and
// Windows. The voice-setup skill starts it; secrets go from the page straight to this computer
// (never through the chat).
//
//   node bin/setup-page.mjs              http://127.0.0.1:4777 (port: VOICE_SETUP_PORT)
//   node bin/setup-page.mjs --practice   walk through it without touching a real bridge:
//                                        scratch folder, no tunnel, the Gemini key isn't checked
//
// Each step runs the matching script (join.mjs, set-gemini-key.mjs, pair.mjs) with the secret on
// stdin. Started by the Underboss plugin (VOICE_MANAGER = its plugin/scripts/voice.mjs), the page also
// starts the background service itself once the invite and key are in, and after a phone has
// signed in it stays as Underboss's status page: running here, reachable from the phone, Claude's
// helper, phones signed in. Only reachable from this computer: it listens on 127.0.0.1, checks the Host header, and
// writes need a custom header, which a web page elsewhere can't send without a CORS preflight.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { hidePhoneCode, showPhoneCode } from './phone-code.mjs'
import { bridgeUrl } from './port.mjs'

const bin = path.dirname(fileURLToPath(import.meta.url))
const practice = process.argv.includes('--practice')
const root = practice ? fs.mkdtempSync(path.join(os.tmpdir(), 'voice-setup-practice-')) : path.resolve(bin, '..')
if (practice) {
  // join.mjs's localize step rewrites the coordinator's instructions, so the scratch folder needs a copy.
  fs.mkdirSync(path.join(root, 'coordinator'), { recursive: true })
  fs.copyFileSync(path.join(bin, '..', 'coordinator', 'VOICE_COORDINATOR.md'), path.join(root, 'coordinator', 'VOICE_COORDINATOR.md'))
}
const PORT = Number(process.env.VOICE_SETUP_PORT ?? 4777)
const MANAGER = process.env.VOICE_MANAGER ?? ''

function run(script, args = [], input = '') {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(bin, script), ...args, ...(practice ? ['--dry-run'] : [])], {
      env: { ...process.env, VB_ROOT: root },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('close', (code) => resolve({ ok: code === 0, out: out.trim(), err: err.trim() }))
    child.stdin.end(input)
  })
}

// Which steps are done. Values are never sent to the page, only whether they're set.
function envValue(key) {
  try {
    const line = fs.readFileSync(path.join(root, 'server', '.env'), 'utf8').split('\n').find((l) => l.startsWith(`${key}=`))
    return line?.slice(key.length + 1).trim() ?? ''
  } catch {
    return ''
  }
}
const answers = async (url, ms = 1500) => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(ms) })).ok
  } catch {
    return false
  }
}
// The bridge's own view (local token): coordinator state and phone sign-ins.
async function bridgeStatus() {
  try {
    const token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
    const r = await fetch(bridgeUrl('/local/status'), { headers: { 'X-Local-Token': token }, signal: AbortSignal.timeout(2000) })
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}
// Claude Code's command-line tool, which the coordinator runs on: found and signed in?
let claudeCache = { at: 0, value: null }
let loginAt = 0 // "Sign in to Claude" was clicked: look again every few seconds for 5 minutes
let claudeMissingSince = 0 // the helper wasn't found: when we first saw that (the page heals it after 90 s)
let claudeHealing = null
// Where Claude Code's command-line tool is: the .env's CLAUDE_BIN, else the setup's own record of it (config.json)
// and the places its installers use. Before 2026-12-12 only CLAUDE_BIN counted, and a "not found" from before the
// invite step wrote the .env stayed on screen for 30 s: Menawer's PC said "helper isn't on this computer yet" with
// claude.exe already in ~/.voice/bin.
function claudeBin() {
  const fromEnv = envValue('CLAUDE_BIN')
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv
  const home = process.env.VOICE_HOME || path.join(os.homedir(), '.voice')
  let fromConfig = ''
  try {
    fromConfig = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).claude || ''
  } catch {}
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude'
  return [process.env.VOICE_CLAUDE, fromConfig, path.join(home, 'bin', exe), path.join(os.homedir(), '.local', 'bin', exe)].find((c) => c && fs.existsSync(c)) || ''
}
// Still missing after 90 s: the page installs it itself (voice.mjs claude), once at a time, instead of asking the
// person to run anything (Menawer: setup heals itself; failures are reported by voice.mjs's fail()).
function healClaude() {
  if (practice || !MANAGER || claudeHealing) return
  claudeHealing = spawn(process.execPath, [MANAGER, 'claude'], { env: process.env, stdio: 'ignore', windowsHide: true })
  claudeHealing.on('exit', () => {
    claudeHealing = null
    claudeCache.at = 0
  })
  claudeHealing.on('error', () => (claudeHealing = null))
}
let practiceSignedIn = false
function claudeStatus() {
  if (practice) return { found: true, signedIn: practiceSignedIn }
  const fresh = !claudeCache.value?.found ? 3000 : Date.now() - loginAt < 300_000 ? 4000 : 30_000
  if (claudeCache.value && Date.now() - claudeCache.at < fresh) return claudeCache.value
  const bin = claudeBin()
  let value = { found: false, signedIn: false, installing: Boolean(claudeHealing) }
  if (bin) {
    claudeMissingSince = 0
    value = { found: true, signedIn: false }
    try {
      const out = execFileSync(bin, ['auth', 'status'], { encoding: 'utf8', timeout: 15_000, windowsHide: true })
      value.signedIn = /"loggedIn"\s*:\s*true/.test(out)
    } catch {}
  } else {
    claudeMissingSince ||= Date.now()
    if (Date.now() - claudeMissingSince > 90_000) healClaude()
  }
  claudeCache = { at: Date.now(), value }
  return value
}
// Is the background service loaded in launchd? The page only ever starts Underboss when it isn't: a
// slow health answer from a busy bridge (a call starting) must never restart it. On 2026-12-09
// 22:20 it did: one health check timed out 4 s into his call, the page re-installed the service,
// which killed the bridge mid-call, and launchd refused the reload that followed.
const LABEL = process.env.VOICE_LABEL || 'app.voice.bridge'
async function serviceLoaded() {
  // Windows (bin/win-service.mjs): is the service's supervisor alive?
  if (process.platform === 'win32') return (await import('./win-service.mjs')).running(LABEL)
  if (process.platform !== 'darwin') return null
  try {
    execFileSync('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore', timeout: 5000 })
    return true
  } catch {
    return false
  }
}
// Their own Underboss folder, outside the protected Desktop / Documents / Downloads (voice.mjs workFolder()). The last
// step opens a Claude session in it: Claude desktop's link takes a full path, which only this page (on their computer)
// knows, so the website's walkthrough can't do this part.
const FOLDER = practice ? path.join(root, 'Underboss') : path.join(os.homedir(), 'Underboss')
function folderInfo() {
  // On Windows too since 16 Dec 2026: new sessions go there by default (voice.mjs workFolder()).
  try {
    fs.mkdirSync(FOLDER, { recursive: true })
  } catch {}
  const shown = practice ? FOLDER : FOLDER.replace(os.homedir(), process.platform === 'win32' ? '%USERPROFILE%' : '~')
  return { path: FOLDER, shown, mac: process.platform === 'darwin', link: `claude://code/new?folder=${encodeURIComponent(FOLDER)}` }
}

let starting = null // the service is being started from this page
let startError = ''
async function status() {
  const origin = envValue('PUBLIC_ORIGIN')
  const bridge = practice || (await answers(bridgeUrl('/healthz'), 4000))
  const service = practice || !MANAGER ? null : await serviceLoaded()
  // Voice credit (2026-12-11): join.mjs wrote the Underboss relay settings, so speech runs on the Underboss server
  // and no key of their own is needed (the relay settings take over every Gemini and OpenAI call).
  const credit = envValue('VOICE_RELAY_URL').length > 0 && envValue('VOICE_RELAY_TOKEN').length > 0
  const s = { practice, managed: Boolean(MANAGER), origin, invite: /^https:\/\//.test(origin), gemini: credit || envValue('GEMINI_API_KEY').length > 0, credit, bridge, service, starting: Boolean(starting), startError, claude: claudeStatus(), folder: folderInfo() }
  if (practice || !bridge) return s
  const [remote, local] = await Promise.all([origin ? answers(`${origin}/healthz`, 5000) : false, bridgeStatus()])
  return { ...s, remote, coordinator: local?.coordinator?.status ?? 'unknown', paired: local?.paired ?? { count: 0, lastAt: null }, chats: local?.chats ?? null }
}

// The plugin's manager starts the background service (LaunchAgent) and waits for it to answer. A service that is
// loaded and answering is left alone. One that is loaded but not answering (crashing over and over: 2026-12-11 on
// Menawer's PC, where Start then did nothing) still goes through the manager: `start` never reinstalls a loaded
// service, it waits for it and, if it still doesn't answer, gets a newer version when one is out (self-healing).
function startService() {
  if (starting) return starting
  startError = ''
  starting = (async () => {
    if ((await serviceLoaded()) && (await answers(bridgeUrl('/healthz'), 4000))) return true
    return runManagerStart()
  })().finally(() => (starting = null))
  return starting
}

function runManagerStart() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MANAGER, 'start'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => {
      if (code !== 0) startError = lastLine(out).replace(/^✗ /, '') || 'Underboss did not start.'
      resolve(code === 0)
    })
  })
}

const lastLine = (s) => s.split('\n').filter(Boolean).pop() ?? ''

// The sign-in code on screen. It stays valid for as long as the page is open (2026-12-12, Menawer: "codes don't expire
// while someone is still setting up"; a friend's ran out while he installed the app). An open page asks for it every few
// seconds; each time with less than CODE_LEFT to go, the bridge's storage/pairing.json gets another CODE_MS and
// underbossai.com is told again. With the page closed it runs out by itself. It still works once, and five wrong tries
// still delete it: then, and after CODE_MAX, the page gets a new one by itself.
const CODE_MS = 15 * 60_000
const CODE_LEFT = 13 * 60_000
const CODE_MAX = 2 * 3_600_000
const pairingFile = path.join(root, 'storage', 'pairing.json')
let shown = null // { code, origin, svg, lookup, expiresAt, hash, madeAt, toldAt }
let making = null
const readPairing = () => {
  try {
    return JSON.parse(fs.readFileSync(pairingFile, 'utf8'))
  } catch {
    return null
  }
}
const lastPairedAt = () => {
  try {
    return Number(JSON.parse(fs.readFileSync(path.join(root, 'storage', 'paired.json'), 'utf8')).lastAt) || 0
  } catch {
    return 0
  }
}
function makeCode() {
  making ??= (async () => {
    const madeAt = Date.now()
    const r = await run('pair.mjs', ['--json'])
    if (!r.ok) throw new Error(lastLine(r.err) || 'Could not make a pairing code.')
    shown = { ...JSON.parse(r.out), hash: readPairing()?.hash, madeAt, toldAt: madeAt }
    return shown
  })().finally(() => (making = null))
  return making
}
// Longer life for the waiting code, written into the file only while it exists ('r+'): a code used this very moment
// (the bridge deletes the file) can't come back.
function extendCode(p) {
  const expiresAt = Date.now() + CODE_MS
  let fd
  try {
    fd = fs.openSync(pairingFile, 'r+')
    const text = JSON.stringify({ ...p, expiresAt })
    fs.writeSync(fd, text, 0)
    fs.ftruncateSync(fd, Buffer.byteLength(text))
    shown.expiresAt = expiresAt
  } catch {
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
const codeView = (state = 'waiting') => ({ state, code: shown.code, origin: shown.origin, svg: shown.svg, lookup: shown.lookup, expiresAt: shown.expiresAt })
/** What the open page shows now. 'used' = a phone signed in with it; 'replaced' = another code was made elsewhere. */
async function currentCode() {
  if (making) await making
  if (!shown) {
    await makeCode()
    return codeView()
  }
  const p = readPairing()
  if (!p) {
    await new Promise((r) => setTimeout(r, 300)) // the bridge deletes the code just before it notes the sign-in
    if (making) return await making, codeView()
    if (!shown) return currentCode()
    if (lastPairedAt() >= shown.madeAt) {
      const view = codeView('used')
      shown = null
      void hidePhoneCode(root)
      return view
    }
    await makeCode() // five wrong tries deleted it
    return codeView()
  }
  if (p.hash !== shown.hash) {
    if (p.expiresAt > Date.now()) return codeView('replaced')
    await makeCode()
    return codeView()
  }
  if (Date.now() - shown.madeAt > CODE_MAX) {
    await makeCode()
    return codeView()
  }
  if (p.expiresAt - Date.now() < CODE_LEFT) extendCode(p)
  // Every 4 minutes, or every 20 s while underbossai.com didn't answer, without holding up the page.
  if (p.short && Date.now() - shown.toldAt > (shown.lookup ? 240_000 : 20_000)) {
    const now = shown
    now.toldAt = Date.now()
    showPhoneCode(root, now.code).then((r) => {
      if (r === 'taken' && shown === now) void makeCode().catch(() => {}) // ours had lapsed there and the letters are someone else's
      else now.lookup = r === 'ok'
    })
  }
  return codeView()
}

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN' })
    res.end(type === 'application/json' ? JSON.stringify(body) : body)
  }
  const host = req.headers.host ?? ''
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return send(403, { error: 'Local only' })

  if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) return send(200, PAGE, 'text/html; charset=utf-8')
  if (req.method === 'GET' && req.url === '/api/status') return send(200, await status())
  if (req.method === 'GET' && req.url === '/api/pair') {
    try {
      return send(200, await currentCode())
    } catch (e) {
      return send(400, { error: e.message })
    }
  }
  if (req.method !== 'POST' || req.headers['x-voice-setup'] !== '1') return send(404, { error: 'Not found' })

  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > 10_000) return send(413, { error: 'Too long' })
  }
  let input = {}
  try {
    input = JSON.parse(body || '{}')
  } catch {}

  if (req.url === '/api/invite') {
    const r = await run('join.mjs', [], String(input.code ?? '').trim())
    return send(r.ok ? 200 : 400, r.ok ? { ok: true, message: lastLine(r.out) } : { error: lastLine(r.err) || 'That invite code did not work.' })
  }
  if (req.url === '/api/gemini') {
    const r = await run('set-gemini-key.mjs', [], String(input.key ?? '').trim())
    return send(r.ok ? 200 : 400, r.ok ? { ok: true } : { error: lastLine(r.err) || 'That key did not work.' })
  }
  if (req.url === '/api/start') {
    if (!MANAGER || practice) return send(400, { error: 'Start Underboss from the chat (Claude does this step).' })
    const st = await status()
    if (!st.invite || !st.gemini) return send(400, { error: 'Do steps 1 and 2 first.' })
    startService()
    return send(202, { ok: true })
  }
  if (req.url === '/api/claude-login') {
    if (practice) {
      setTimeout(() => (practiceSignedIn = true), 4000)
      return send(202, { ok: true })
    }
    // Claude Code's own sign-in (it opens the browser); the coordinator runs on it.
    const bin = claudeBin()
    if (!bin) {
      healClaude()
      return send(400, { error: 'Claude is still being set up on this computer. Try again in a minute.' })
    }
    const child = spawn(bin, ['auth', 'login'], { env: process.env, detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    claudeCache.at = 0
    loginAt = Date.now()
    return send(202, { ok: true })
  }
  if (req.url === '/api/pair') {
    // "New code": the one on screen stops working. (Showing the page again, or in a second tab, keeps the same one.)
    try {
      await makeCode()
      return send(200, codeView())
    } catch (e) {
      return send(400, { error: e.message })
    }
  }
  send(404, { error: 'Not found' })
})

server.listen(PORT, '127.0.0.1', () => {
  // Its own pid, so the plugin's manager can stop it however it was started (on Windows through Task Scheduler).
  if (MANAGER && process.env.VOICE_HOME) fs.writeFileSync(path.join(process.env.VOICE_HOME, 'page.pid'), String(process.pid))
  console.log(`Underboss setup page: http://127.0.0.1:${PORT}${practice ? `   (practice mode, scratch folder ${root})` : ''}`)
})
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy: is the setup page already open?` : e.message)
  process.exit(1)
})

// The page itself (2026-12-11; Menawer by voice: "guide them one step at a time, with a picture of where to click and a
// small animation"). Same look as underbossai.com (dark, never red). One step shows at a time; finished ones fold into a
// line with a tick. Steps: invite (filled in from ?code=), voice (included with credit), Claude's sign-in for the
// helper (only when it's needed), the phone. Then the status page, with the button that opens their Underboss folder.
// No template placeholders or backticks below: this whole page is one template string.
// Getting the app, on the last step (16 Dec 2026, Menawer by voice: iPhone people see the TestFlight public link; Android
// keeps its download page with the APK). Codes to scan with the phone's camera, made here like the pairing code
// (bin/pair.mjs); none if the bridge's packages aren't there yet.
const TESTFLIGHT = 'https://testflight.apple.com/join/tBrVeggK'
const ANDROID_APP = 'https://underbossai.com/app/android'
let appQr = null
try {
  const QR = createRequire(path.join(bin, '..', 'server', 'package.json'))('qrcode')
  const svg = (u) => QR.toString(u, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })
  appQr = { iphone: await svg(TESTFLIGHT), android: await svg(ANDROID_APP) }
} catch {}
const bare = (u) => u.replace(/^https:\/\//, '')

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Underboss</title><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1024 1024'%3E %3Crect width='1024' height='1024' rx='200' fill='%230d0d0f'/%3E %3Cg transform='translate(512 504) scale(1.32) translate(-512 -504)'%3E %3Cpath fill='%23c9a46e' d='M304 545L331 425C340 385 365 366 400 366C444 366 472 400 512 400C552 400 580 366 624 366C659 366 684 385 693 425L720 545Z'/%3E %3Cpath fill='%237a5634' d='M304 545H720L729 585H295Z'/%3E %3Crect fill='%23c9a46e' x='195' y='605' width='634' height='38' rx='19'/%3E %3C/g%3E %3C/svg%3E"><style>
:root{color-scheme:dark;--bg:#0d0d0f;--surface:#17171b;--text:#ece9e2;--muted:#a7a39b;--line:#2a2a2f;--acc:#9db0d3;--ink:#0d0d0f;--ok:#7fc49a;--warn:#e0b45c;--bad:#e0a35c}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:var(--bg);color:var(--text);font:17px/1.55 Figtree,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:560px;margin:0 auto;padding:28px 18px 56px}
.brand{display:flex;align-items:center;gap:10px;font:700 22px "Bodoni Moda",Didot,"Bodoni 72",Georgia,serif;margin-bottom:22px}
h1{font:700 38px/1.1 "Bodoni Moda",Didot,"Bodoni 72",Georgia,serif;margin:0 0 6px}.sub{color:var(--muted);margin:0 0 18px}
.practice{background:#2b2a1d;color:#f0e2a8;border:1px solid #57502a;border-radius:10px;padding:8px 12px;margin-bottom:16px;font-size:14px}
.dots{display:flex;gap:6px;margin:0 0 14px}.dots span{width:34px;height:5px;border-radius:3px;background:var(--line)}.dots span.done{background:#56627a}.dots span.on{background:var(--acc)}
.step{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:16px 18px;margin-bottom:10px}
.step.locked{display:none}.step.done{padding:10px 18px}.step.done .body{display:none}
.head{display:flex;align-items:center;gap:12px}.num{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:13px;border:1.5px solid var(--muted);color:var(--muted);flex:none}
.open .num{border-color:var(--acc);color:var(--acc)}.done .num{background:var(--ok);border-color:var(--ok);color:var(--ink)}.done .num::after{content:"\\2713"}.done .num b{display:none}
.head h2{font:700 24px/1.2 "Bodoni Moda",Didot,"Bodoni 72",Georgia,serif;margin:0;flex:1}.done .head h2{font:600 16px Figtree,system-ui,sans-serif;color:var(--muted)}.state{font-size:13px;color:var(--muted)}
.body{margin-top:12px}.body p{margin:0 0 10px;color:var(--muted)}.body p b,.body li b{color:var(--text)}
input{width:100%;font:inherit;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--text)}
button,.btn{display:block;text-align:center;text-decoration:none;margin-top:10px;width:100%;font:inherit;font-weight:700;padding:13px;border:0;border-radius:999px;background:var(--acc);color:var(--ink);cursor:pointer}
button.quiet,.btn.quiet{background:transparent;color:var(--acc);border:1px solid var(--line);font-weight:600}
button:disabled{opacity:.5;cursor:default}.err{color:var(--bad);font-size:15px;margin-top:8px}a{color:var(--acc)}
.qr{background:#fff;border-radius:16px;padding:14px;width:min(280px,80vw);margin:6px auto 12px}.qr svg{display:block;width:100%;height:auto}
.getapp{border:1px solid var(--line);border-radius:12px;padding:10px 14px;margin:0 0 14px}.getapp p{margin:4px 0}.appqr summary{cursor:pointer;color:var(--acc);margin-top:6px}
.apps{display:flex;gap:18px;justify-content:center;flex-wrap:wrap}.apps figure{margin:8px 0 0;text-align:center;color:var(--muted)}.qr.sm{width:140px;padding:8px;border-radius:10px;margin:0 auto 6px}
code{font:600 20px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.04em;color:var(--text)}.center{text-align:center}
.big{display:flex;align-items:center;gap:12px;margin-bottom:6px}.dot{width:14px;height:14px;border-radius:50%;background:var(--muted);flex:none}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}.dot.warn{background:var(--warn)}.big h2{margin:0;font:700 26px "Bodoni Moda",Didot,Georgia,serif}
.row{display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--line)}.row:first-child{border-top:0}
.row .dot{margin-top:7px;width:10px;height:10px}.row b{display:block;font-weight:600}.row span{color:var(--muted);font-size:15px}
.folder{border-color:var(--acc)}.folder h2{font:700 24px "Bodoni Moda",Didot,Georgia,serif;margin:0 0 6px}.folder p{color:var(--muted);margin:0 0 8px}
.path{font:600 15px ui-monospace,Menlo,Consolas,monospace;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:6px 10px;display:inline-block}
.art{margin:12px 0;border-radius:14px;background:#08080a;border:1px solid var(--line);overflow:hidden}.art svg{display:block;width:100%;height:auto}
.art text{font-family:Figtree,system-ui,-apple-system,"Segoe UI",sans-serif}
.g-cursor{animation:g-point 4.2s ease-in-out infinite}
@keyframes g-point{0%{transform:translate(80px,70px);opacity:0}8%{opacity:1}42%{transform:translate(0,0)}48%{transform:translate(0,0) scale(.86)}54%,86%{transform:translate(0,0);opacity:1}100%{transform:translate(0,0);opacity:0}}
.g-ripple{transform-box:fill-box;transform-origin:center;opacity:0;animation:g-ripple 4.2s ease-out infinite}
@keyframes g-ripple{0%,47%{transform:scale(.3);opacity:0}50%{opacity:.95}78%,100%{transform:scale(1.7);opacity:0}}
.g-halo{opacity:0;animation:g-halo 4.2s ease-in-out infinite}@keyframes g-halo{0%,38%{opacity:0}50%,84%{opacity:1}100%{opacity:0}}
.g-beam{opacity:0;animation:g-beam 4.2s ease-in-out infinite}@keyframes g-beam{0%,55%{opacity:0}65%,90%{opacity:1}100%{opacity:0}}
@media (prefers-reduced-motion:reduce){.art *{animation:none!important}.g-halo{opacity:1}}
</style></head><body><main>
<div class="brand"><svg width="34" height="20" viewBox="0 0 54 26" aria-hidden="true"><path d="M7 20l3-12c1-4 3.5-6 7-6 4.4 0 7.2 3.4 11.2 3.4S35 2 39.4 2c3.5 0 6 2 7 6l3 12z" fill="#c9a46e"/><rect x="2" y="21" width="50" height="5" rx="2.5" fill="#c9a46e"/></svg>Underboss</div>
<div id="practice" class="practice" hidden>Practice mode: nothing real is changed.</div>
<div id="setup">
<h1>Almost there</h1><p class="sub">A few steps, one at a time. Your code and keys stay on this computer.</p>
<div class="dots" aria-hidden="true"><span></span><span></span><span></span><span></span></div>

<section class="step" id="s1"><div class="head"><div class="num"><b>1</b></div><h2>Your invite</h2><span class="state"></span></div>
<div class="body"><p>Type the invite code from your invite page (it looks like <b>K7P-4QX</b>).</p>
<input id="invite" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="K7P-4QX"><button id="b1">Connect</button><div class="err" id="e1"></div></div></section>

<section class="step" id="s2"><div class="head"><div class="num"><b>2</b></div><h2>The voice</h2><span class="state"></span></div>
<div class="body"><p id="credit" hidden>Nothing to do here: your invite comes with the voice, so you don't need a key.</p><div id="ownkey"><p>Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a>, click <b>Create API key</b>, copy it and paste it here. It's checked with Google, then saved only on this computer.</p>
<input id="key" type="password" autocomplete="off" placeholder="AIza…"><button id="b2">Save key</button><div class="err" id="e2"></div></div></div></section>

<section class="step" id="s3"><div class="head"><div class="num"><b>3</b></div><h2>Sign in to Claude</h2><span class="state"></span></div>
<div class="body"><div id="login"><p>Underboss passes your words to Claude on this computer, so it needs your Claude sign-in once. Click the button: a Claude page opens in your browser. Click <b>Authorize</b> there, then come back to this page.</p>
<figure class="art"><svg viewBox="0 0 480 300" role="img" aria-label="A Claude page in your browser: click Authorize" xmlns="http://www.w3.org/2000/svg">
<rect x="10" y="10" width="460" height="280" rx="10" fill="#141418" stroke="#2e2e35"/><path d="M10 38V20a10 10 0 0 1 10-10h440a10 10 0 0 1 10 10v18z" fill="#1c1c21"/>
<rect x="22" y="44" width="436" height="22" rx="11" fill="#1d1d23"/><text x="40" y="59" font-size="10.5" fill="#8d8a84">claude.ai/oauth/authorize</text>
<circle cx="240" cy="104" r="16" fill="#d97757" fill-opacity=".85"/><text x="240" y="146" text-anchor="middle" font-size="15" font-weight="700" fill="#e9e6df">Claude Code would like to connect</text>
<text x="240" y="166" text-anchor="middle" font-size="11" fill="#8d8a84">to your Claude account</text>
<rect class="g-halo" x="156" y="186" width="168" height="44" rx="22" fill="none" stroke="#9db0d3" stroke-width="2.5"/>
<rect x="160" y="190" width="160" height="36" rx="18" fill="#e9e6df"/><text x="240" y="213" text-anchor="middle" font-size="13" font-weight="700" fill="#111">Authorize</text>
<circle class="g-ripple" cx="262" cy="208" r="15" fill="none" stroke="#9db0d3" stroke-width="3"/>
<g transform="translate(262 208)"><g class="g-cursor"><path d="M0 0V21l5.2-4.6 3.6 8.1 4-1.8-3.6-7.9H16z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></g></g>
</svg></figure>
<button id="blogin1">Sign in to Claude</button><p id="loginwait" class="center" hidden>Waiting for you to click <b>Authorize</b> in the new tab…</p></div>
<p id="noclaude" hidden>Getting Claude ready on this computer… This takes a minute or two; nothing to do.</p>
<button id="bskip" class="quiet">Skip for now</button><div class="err" id="e5"></div></div></section>

<section class="step" id="s4"><div class="head"><div class="num"><b>4</b></div><h2>Connect your phone</h2><span class="state"></span></div>
<div class="body"><p id="wait">Starting Underboss on this computer…</p><button id="bstart" hidden>Try again</button>
<div id="pair" hidden><div class="getapp"><p><b>No app on your phone yet?</b></p>
<p>iPhone: <a href="${TESTFLIGHT}" target="_blank" rel="noopener"><b>${bare(TESTFLIGHT)}</b></a> (TestFlight) · Android: <a href="${ANDROID_APP}" target="_blank" rel="noopener"><b>${bare(ANDROID_APP)}</b></a></p>
${appQr ? `<details class="appqr"><summary>Show codes to scan with your phone camera</summary><div class="apps"><figure><div class="qr sm">${appQr.iphone}</div>iPhone</figure><figure><div class="qr sm">${appQr.android}</div>Android</figure></div></details>` : ''}</div><p>On your phone, open the <b>Underboss</b> app, tap <b>Scan QR code</b> and point the phone at this code.</p>
<figure class="art"><svg viewBox="0 0 480 300" role="img" aria-label="In the Underboss app on your phone, tap Scan QR code, then point it at the code on this screen" xmlns="http://www.w3.org/2000/svg">
<rect x="40" y="18" width="150" height="266" rx="24" fill="#141418" stroke="#4a4a52" stroke-width="2"/><rect x="92" y="26" width="46" height="8" rx="4" fill="#26262d"/>
<path d="M95 92l3-12c1-4 3.5-6 7-6 4.4 0 7.2 3.4 11.2 3.4s6.8-3.4 11.2-3.4c3.5 0 6 2 7 6l3 12z" fill="#c9a46e"/><rect x="91" y="94" width="50" height="5" rx="2.5" fill="#c9a46e"/>
<text x="115" y="124" text-anchor="middle" font-size="14" font-weight="700" fill="#e9e6df">Underboss</text>
<rect x="62" y="138" width="106" height="6" rx="3" fill="#2a2a31"/><rect x="72" y="150" width="86" height="6" rx="3" fill="#2a2a31"/>
<rect class="g-halo" x="58" y="190" width="114" height="40" rx="20" fill="none" stroke="#9db0d3" stroke-width="2.5"/>
<rect x="62" y="194" width="106" height="32" rx="16" fill="#9db0d3"/><text x="115" y="214" text-anchor="middle" font-size="11.5" font-weight="700" fill="#0d0d0f">Scan QR code</text>
<text x="115" y="250" text-anchor="middle" font-size="9.5" fill="#8d8a84">Or type the code</text>
<circle class="g-ripple" cx="128" cy="210" r="15" fill="none" stroke="#9db0d3" stroke-width="3"/>
<g transform="translate(128 210)"><g class="g-cursor"><circle r="11" fill="#fff" fill-opacity=".35" stroke="#fff" stroke-width="1.5"/></g></g>
<path class="g-beam" d="M190 120L300 96M190 160L300 206" stroke="#9db0d3" stroke-width="1.5" stroke-dasharray="4 4" fill="none"/>
<rect x="290" y="60" width="160" height="182" rx="10" fill="#141418" stroke="#2e2e35"/><rect x="320" y="86" width="100" height="100" rx="6" fill="#fff"/>
<path d="M330 96h22v22h-22zM388 96h22v22h-22zM330 154h22v22h-22zM364 104h10v10h-10zM366 132h12v12h-12zM392 140h10v10h-10zM360 160h10v16h-10zM384 164h18v10h-18z" fill="#111"/>
<rect x="335" y="204" width="70" height="7" rx="3.5" fill="#2a2a31"/><text x="370" y="232" text-anchor="middle" font-size="10" fill="#8d8a84">this page</text>
</svg></figure>
<div class="qr" id="qr"></div><p class="center">Or type this code in the app<span class="withname">, with the computer name <b class="cname"></b></span>:</p>
<p class="center"><code id="code"></code></p><p class="center" id="left"></p><button id="b3" class="quiet">New code</button></div><div class="err" id="e3"></div></div></section>
</div>

<div id="dash" hidden>
<h1 id="dtitle">Underboss</h1><p class="sub" id="where"></p>
<section class="step"><div class="big"><div class="dot" id="overall"></div><h2 id="headline"></h2></div>
<div id="rows"></div><button id="bpair" class="quiet">Connect another phone</button>
<div id="pair2" hidden><div class="qr" id="qr2"></div><p class="center">On the phone, open the <b>Underboss</b> app and tap <b>Scan QR code</b>. Or type this code in it<span class="withname">, with the computer name <b class="cname"></b></span>:</p><p class="center"><code id="code2"></code></p><p class="center" id="left2"></p><button id="b4" class="quiet">New code</button></div><p class="center" id="joined" hidden><b>Your phone is connected.</b></p>
<p class="center" id="closeit">You can close this page, the chat and the Claude app. Underboss keeps working while this computer is on and awake, and starts again by itself after a restart.</p>
<div class="err" id="e4"></div></section>
<section class="step" id="folderbox"><p><b>Your Underboss folder</b> is where new sessions go. Want Claude to make pictures or documents you can open on your phone? Start that chat here.</p><p id="fkeep" hidden>Tip: keep your projects here or anywhere in your home folder, not in Desktop, Documents or Downloads. Your Mac locks those, so it keeps asking for permission and their pictures can't reach your phone.</p>
<a class="btn quiet" id="fopen" href="#">Start a chat for that</a><p class="center" id="fnote">If Claude asks <b>"Trust this workspace?"</b>, click Yes.</p></section>
</div>
</main><script>
const $=(id)=>document.getElementById(id);let st={},pair=null,box='',wantPair=false,autoStarted=false;
const params=new URLSearchParams(location.search),previewDash=params.has('dash');
const skipped=()=>{try{return localStorage.getItem('ub.skipClaude')==='1'}catch(e){return false}};
const post=(url,body)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Voice-Setup':'1'},body:JSON.stringify(body||{})}).then(async r=>{const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'Something went wrong.');return j});
function mark(id,state,text){const s=$(id);for(const c of ['done','open','locked'])s.classList.toggle(c,state===c);s.querySelector('.state').textContent=text||''}
const ago=(t)=>{const m=Math.round((Date.now()-t)/60000);return m<1?'just now':m<60?m+' min ago':m<1440?Math.round(m/60)+' h ago':Math.round(m/1440)+' days ago'};
const esc=(s)=>String(s).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]);
function row(state,title,detail,extra){return '<div class="row"><div class="dot '+state+'"></div><div><b>'+title+'</b><span>'+detail+'</span>'+(extra||'')+'</div></div>'}
// The code on screen, box 'pair' (first phone) or 'pair2' (another one). Asked again every few seconds: that keeps it valid.
const IDS={pair:['qr','code','left','e3'],pair2:['qr2','code2','left2','e4']};
function showCode(p){const [qr,code,left]=IDS[box];
  if(!pair||pair.code!==p.code){$(qr).innerHTML=p.svg;$(code).textContent=p.code}
  pair=p;$(box).hidden=false;$('joined').hidden=true;if(box==='pair')$('wait').hidden=true;
  const n=(p.origin||'').replace('https://','').replace('.underbossai.com','');
  document.querySelectorAll('.cname').forEach(e=>e.textContent=n);document.querySelectorAll('.withname').forEach(e=>e.hidden=!!p.lookup);
  $(left).textContent=p.state==='replaced'?'A newer code was made for this computer. Tap New code to use this page.':'Works once. Stays valid while this page is open.'}
let asking=false;
async function code(which,fresh){if(asking)return;asking=true;box=which;
  try{const p=fresh?await post('/api/pair'):await fetch('/api/pair').then(async r=>{const j=await r.json();if(!r.ok)throw new Error(j.error);return j});
    if(p.state==='used'){$(box).hidden=true;$('joined').hidden=false;pair=null;wantPair=false;box=''}
    else{showCode(p);$(IDS[box][3]).textContent=''}}
  catch(e){if(box)$(IDS[box][3]).textContent=e.message&&!/fetch/i.test(e.message)?e.message:'Underboss on this computer isn’t answering. Trying again…'}
  finally{asking=false}}
// One-tap Copy for anything the person gives Claude (Menawer, 2026-12-12: never "type this").
document.addEventListener('click',e=>{const b=e.target.closest('[data-copy]');if(!b)return;navigator.clipboard.writeText(b.dataset.copy).then(()=>{b.textContent='Copied';setTimeout(()=>b.textContent='Copy',2000)},()=>{})});
const say=(t)=>'tell Claude: <b>“'+esc(t)+'”</b> <button class="quiet" data-copy="'+esc(t)+'">Copy</button>';

async function claudeLogin(btn,err){btn.disabled=true;try{await post('/api/claude-login');btn.textContent='Opening a Claude page in your browser…';const w=$('loginwait');if(w)w.hidden=false}catch(e){$(err).textContent=e.message;btn.disabled=false}}
// Can every running chat be called by name (services/chat_names.ts)?
function chatsText(c){
  const n=c.found===1?'1 running':c.found+' running';
  if(!c.closed.length)return n+(c.found===1?', and it can be called by name.':', all can be called by name.');
  return n+'. Can’t be called yet: '+c.closed.slice(0,5).map(esc).join(', ')+'. Close and open '+(c.closed.length===1?'it':'them')+' again in Claude.';
}
function dash(){
  const paired=st.paired&&st.paired.count>0,coord=st.coordinator,cl=st.claude||{};
  const host=(st.origin||'').replace('https://','');
  const rows=[
    row(st.bridge?'ok':'bad','Running on this computer',st.bridge?'Starts by itself when you sign in to the computer.':'Not answering. It restarts by itself; if this stays, '+say('Check Underboss')),
    row(st.remote?'ok':'bad','Reachable from your phone',st.remote?esc(host):'Not reachable at '+esc(host)+' yet. Underboss keeps trying by itself; it can take a few minutes.'),
    row(!cl.found?'warn':!cl.signedIn?'warn':coord==='ready'?'ok':'warn','Claude helper',!cl.found?'Getting Claude ready on this computer…':!cl.signedIn?'Needs you to sign in to Claude once.':coord==='ready'?'Ready to pass your words to Claude.':'Starting ('+esc(coord)+')…',cl.found&&!cl.signedIn?'<button id="blogin">Sign in to Claude</button>':''),
    ...(st.chats&&st.chats.found?[row(st.chats.closed.length?'warn':'ok','Your Claude chats',chatsText(st.chats))]:[]),
    row(paired?'ok':'warn','Phone',paired?'Signed in '+ago(st.paired.lastAt)+(st.paired.count>1?' · '+st.paired.count+' sign-ins':''):'No phone signed in yet.'),
  ];
  const good=st.bridge&&st.remote&&cl.signedIn&&coord==='ready'&&paired;
  $('overall').className='dot '+(good?'ok':st.bridge?'warn':'bad');
  $('headline').textContent=good?'Underboss is working':st.bridge?'Underboss needs a look':'Underboss is not running';
  $('dtitle').textContent=good?'You’re set':'Underboss';
  $('where').textContent=good?'Talk to Claude from your phone.':'Your Underboss at '+host;
  $('closeit').hidden=!good;
  $('rows').innerHTML=rows.join('');
  $('folderbox').hidden=!st.folder;if(st.folder){$('fopen').href=st.folder.link;$('fkeep').hidden=!st.folder.mac}
  const b=$('blogin');if(b)b.onclick=()=>claudeLogin(b,'e4');
}
async function refresh(){
  st=await fetch('/api/status').then(r=>r.json());$('practice').hidden=!st.practice;
  if(st.practice&&previewDash){st.remote=true;st.coordinator='ready';st.paired={count:1,lastAt:Date.now()-60000};st.claude={found:true,signedIn:true};st.chats={found:4,closed:[]};st.origin=st.origin||'https://sara.underbossai.com';$('setup').hidden=true;$('dash').hidden=false;dash();return}
  const paired=st.paired&&st.paired.count>0;
  if(st.bridge&&paired&&!st.practice){
    // A phone signed in with the code on screen: switch to the status view (code() clears it once it's used).
    if(pair&&box==='pair')await code('pair');
    if(!pair||$('dash').hidden===false){$('setup').hidden=true;$('dash').hidden=false;dash();
      // ?pair=1 ("Show my Underboss code"): a code is there at once, nothing to click.
      if(wantPair||pair)await code('pair2');return}
  }
  const cl=st.claude||{},ready=st.invite&&st.gemini,claudeOk=cl.signedIn||skipped();
  const now=!st.invite?1:!st.gemini?2:!claudeOk?3:4;
  mark('s1',st.invite?'done':'open',st.invite?(st.origin||'').replace('https://',''):'');
  mark('s2',st.gemini?'done':now===2?'open':'locked',st.credit?'Ready':st.gemini?'Saved':'');$('credit').hidden=!st.credit;$('ownkey').hidden=!!st.credit;
  mark('s3',now>3?'done':now===3?'open':'locked',now>3?(cl.signedIn?'Signed in':'Skipped'):'');
  $('login').hidden=!cl.found;$('noclaude').hidden=!!cl.found;
  mark('s4',now===4?'open':'locked',now===4&&!st.bridge?'Starting…':'');
  document.querySelectorAll('.dots span').forEach((d,i)=>{d.className=i+1<now?'done':i+1===now?'on':''});
  // The service starts as soon as the invite and voice are in, while they sign in to Claude.
  $('wait').hidden=!ready||(st.bridge&&!!pair);$('bstart').hidden=!(ready&&!st.bridge&&st.startError);
  $('wait').textContent=st.bridge?'Making your sign-in code…':st.startError?st.startError:st.managed?'Starting Underboss on this computer… (about a minute)':'Starting Underboss on this computer… (Claude is doing this in the chat.)';
  if(ready&&!st.bridge&&st.managed&&st.service===false&&!st.starting&&!st.startError&&!autoStarted){autoStarted=true;post('/api/start').catch(e=>{$('e3').textContent=e.message})}
  if(now===4&&st.bridge)await code('pair');
}
async function step(btn,err,fn){$(err).textContent='';$(btn).disabled=true;try{await fn();await refresh()}catch(e){$(err).textContent=e.message}finally{$(btn).disabled=false}}
$('b1').onclick=()=>step('b1','e1',async()=>{await post('/api/invite',{code:$('invite').value});$('invite').value=''});
$('b2').onclick=()=>step('b2','e2',async()=>{await post('/api/gemini',{key:$('key').value});$('key').value=''});
$('blogin1').onclick=()=>claudeLogin($('blogin1'),'e5');
$('bskip').onclick=()=>{try{localStorage.setItem('ub.skipClaude','1')}catch(e){}refresh()};
$('bstart').onclick=()=>step('bstart','e3',async()=>{await post('/api/start')});
$('b3').onclick=()=>code('pair',true);
$('b4').onclick=()=>code('pair2',true);
$('bpair').onclick=()=>{wantPair=true;code('pair2')};
if(params.has('pair'))wantPair=true;
// The setup opens this page with ?code=: fill it in and connect once by itself.
const given=params.get('code');let autoTried=false;
if(given)$('invite').value=given;
async function autoConnect(){await refresh();if(given&&!autoTried&&!$('s1').classList.contains('done')){autoTried=true;$('b1').click()}}
autoConnect();setInterval(refresh,3000);
</script></body></html>`
