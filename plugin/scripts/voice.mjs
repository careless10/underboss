#!/usr/bin/env node
// Underboss's manager for the Claude Code plugin. The plugin's skills run it through voice.sh, which
// supplies a private Node.js 22, so nothing here needs a terminal, Homebrew or an admin password:
// it works the same from the Claude desktop app's Code tab as from the CLI.
//
//   install [--source <folder>]   copy the bridge into ~/.voice/bridge, build it, get cloudflared and
//                                 Claude Code's command, then open the Underboss page (invite, key, QR)
//           [--add-plugin]        also add the Underboss plugin to Claude for the whole account (the invite
//                                 page's "Open in Claude" message runs install from a clone in ~/.voice/src)
//   page [--open] [--code CODE]   start the Underboss page (setup until done, then status and pairing);
//                                 --code (also on install) fills in the underbossai.com invite code
//   start                         start the bridge as a background service (the page does this)
//   ensure                        restart the services if they aren't loaded (SessionStart hook)
//   status                        is everything running?
//   update [--source <folder>]    copy and build the newest code, keep settings, restart
//   auto-update [--now] [--asked] update by itself if GitHub has a new version and nobody is using Underboss
//                                 (the running bridge asks twice a day through bin/auto-update.mjs)
//   uninstall [--keep-files]      stop and remove the services and ~/.voice
//
// Everything lives in VOICE_HOME (default ~/.voice): node/, bin/cloudflared, bridge/ (the code,
// its server/.env and storage/), tunnel.token, logs/, config.json. The background services are
// LaunchAgents app.voice.bridge and app.voice.tunnel, so they never collide with a bridge set up
// by hand (local.voice-bridge). Secrets are never printed.
//
// Windows (2026-12-11; Menawer by voice: "make the computer-side setup work on Windows too"): the same commands from
// the Claude desktop app on a PC. Node is the win-x64 zip (voice.sh), cloudflared.exe and claude.exe are fetched the
// same way, and the two services run under bin/win-service.mjs (started at sign-in from the Startup folder,
// restarted if they stop, no admin) with logs in VOICE_HOME/logs.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HOME = process.env.VOICE_HOME || path.join(os.homedir(), '.voice')
const SELF = fileURLToPath(import.meta.url)
const PLUGIN = path.resolve(path.dirname(SELF), '..')
const BRIDGE = path.join(HOME, 'bridge')
const CONFIG = path.join(HOME, 'config.json')
const LOGS = path.join(HOME, 'logs')
const NODE = process.execPath
const PAGE_PORT = Number(process.env.VOICE_SETUP_PORT ?? 4777)
const PAGE_URL = `http://127.0.0.1:${PAGE_PORT}`
const AGENTS = path.join(os.homedir(), 'Library', 'LaunchAgents')
const MAC = process.platform === 'darwin'
const WIN = process.platform === 'win32'
const EXE = WIN ? '.exe' : ''
const DEFAULT_LABELS = { label: 'app.voice.bridge', tunnelLabel: 'app.voice.tunnel' }

// The last lines this run printed, for a failure report.
const recent = []
for (const name of ['log', 'error']) {
  const orig = console[name].bind(console)
  console[name] = (...a) => {
    recent.push(a.map(String).join(' '))
    if (recent.length > 40) recent.shift()
    orig(...a)
  }
}
let step = null
const say = (s) => {
  step = s
  console.log(`› ${s}`)
}
const ok = (s) => console.log(`✓ ${s}`)
function fail(s) {
  console.error(`✗ ${s}`)
  report(s)
  process.exit(1)
}

/**
 * Why it didn't start, in the report (17 Dec 2026: a tester's Mac failed four updates in a row with "didn't start here"
 * and no report said why). The end of a log is added to this run's lines: an install log whole, the bridge's own log only
 * its errors and plain lines such as a crash's stack (its other lines can hold what the person said). Lines are cut to
 * 300 characters; report() hides the home folder and anything shaped like a key.
 */
function attachLog(file, { lines = 40, errorsOnly = false } = {}) {
  try {
    const p = file.replace(/^~(?=[\\/]|$)/, os.homedir())
    const size = fs.statSync(p).size
    const buf = Buffer.alloc(Math.min(size, 256_000))
    const fd = fs.openSync(p, 'r')
    fs.readSync(fd, buf, 0, buf.length, size - buf.length)
    fs.closeSync(fd)
    const keep = (l) => {
      if (!errorsOnly) return l
      try {
        const j = JSON.parse(l)
        if (!(j.level >= 50)) return null
        const err = typeof j.err === 'string' ? j.err : (j.err?.message ?? '')
        return `ERROR ${j.msg ?? ''}${err ? `: ${err}` : ''}`
      } catch {
        return l
      }
    }
    const tail = buf.toString('utf8').split('\n').filter(Boolean).map(keep).filter(Boolean).slice(-lines).map((l) => l.slice(0, 300))
    if (tail.length) recent.push(`--- end of ${file}${errorsOnly ? ' (errors only)' : ''}`, ...tail)
  } catch {}
}

/**
 * A failure goes to underbossai.com by itself, so it reaches Menawer's sessions without anyone reading it out
 * (Menawer, 2026-12-11). What is sent: the step, the error, this run's last 40 lines, the platform, the plugin
 * version, the invite code and this computer's install id (to know whose computer it is); the home folder becomes ~
 * and anything shaped like a key or token is hidden, here and again on the server. At most 6 s, never in the way.
 * UB_REPORTS=off turns it off.
 */
function report(message) {
  if (process.env.UB_REPORTS === 'off') return
  try {
    const home = os.homedir()
    const clean = (t) =>
      t == null
        ? null
        : String(t)
            .split(home).join('~')
            .split(home.replace(/\\/g, '/')).join('~')
            .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|(?:ub1|vbr1|ubr1)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,})/g, '[hidden]')
            .replace(/\b([A-Za-z_]*(?:token|secret|password|api[_-]?key)[A-Za-z_]*)\s*[=:]\s*["']?[^\s"']{6,}/gi, '$1=[hidden]')
    let installId = null
    try {
      installId = fs.readFileSync(path.join(HOME, 'install-id'), 'utf8').trim()
    } catch {}
    const body = JSON.stringify({
      kind: 'setup',
      step: clean(step),
      message: clean(message),
      detail: clean(recent.join('\n')),
      platform: `${process.platform}-${process.arch}`,
      version: pluginVersion(),
      code: option('--code') ?? null,
      installId,
    })
    const url = `${(process.env.UNDERBOSS_URL || 'https://underbossai.com').replace(/\/+$/, '')}/api/report`
    const send = `fetch(process.argv[1],{method:'POST',headers:{'content-type':'application/json'},body:require('fs').readFileSync(0,'utf8'),signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`
    spawnSync(process.execPath, ['-e', send, url], { input: body, timeout: 6000, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
  } catch {}
}
const option = (name) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const flag = (name) => process.argv.includes(name)
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
const readConfig = () => readJson(CONFIG)
function writeConfig(c) {
  fs.mkdirSync(HOME, { recursive: true })
  fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2) + '\n')
}
const pluginVersion = () => readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json'))?.version ?? '0'
const pluginName = () => readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json'))?.name ?? 'underboss'

/** One setting from the bridge's server/.env (only names are ever shown, never secret values). */
function envValue(key) {
  try {
    const line = fs.readFileSync(path.join(BRIDGE, 'server', '.env'), 'utf8').split('\n').find((l) => l.startsWith(`${key}=`))
    return line?.slice(key.length + 1).trim() ?? ''
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------------------------
// Where the bridge code comes from

const looksLikeSource = (dir) =>
  Boolean(dir) && fs.existsSync(path.join(dir, 'server', 'package.json')) && fs.existsSync(path.join(dir, 'coordinator', 'VOICE_COORDINATOR.md'))

/**
 * The repository the plugin came from. A folder marketplace runs the plugin straight from the repo
 * (plugin/ sits next to server/); a GitHub marketplace runs it from Claude Code's cache, but keeps a
 * full clone of the repo under ~/.claude/plugins/marketplaces/<name>.
 */
function findSource() {
  const given = option('--source')
  if (given) {
    if (!looksLikeSource(path.resolve(given))) fail(`${given} doesn't hold the Underboss bridge code (server/ and coordinator/).`)
    return path.resolve(given)
  }
  const beside = path.resolve(PLUGIN, '..')
  if (looksLikeSource(beside)) return beside
  const base = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'marketplaces')
  let dirs = []
  try {
    dirs = fs.readdirSync(base).map((d) => path.join(base, d))
  } catch {}
  const ours = dirs.filter((d) => looksLikeSource(d) && readJson(path.join(d, 'plugin', '.claude-plugin', 'plugin.json'))?.name === pluginName())
  const same = ours.find((d) => readJson(path.join(d, 'plugin', '.claude-plugin', 'plugin.json'))?.version === pluginVersion())
  if (same ?? ours[0]) return same ?? ours[0]
  fail("Couldn't find the Underboss bridge code that came with the plugin. Reinstall the plugin and try again.")
}

/**
 * An update brings the newest code by itself: the folder it copies from is a git clone (Underboss's own ~/.voice/src,
 * or the plugin's clone that Claude Code keeps under plugins/marketplaces), so it is fast-forwarded first. Before
 * (2026-12-11), an update copied whatever that clone held, so a fix on GitHub never reached a computer until Claude
 * Code refreshed the plugin, which a non-technical person never does. Offline or a clone with local changes: the code
 * already there is used.
 */
function pullSource(source) {
  if (!fs.existsSync(path.join(source, '.git'))) return
  const git = (args) => spawnSync('git', ['-C', source, ...args], { stdio: 'ignore', timeout: 120_000, windowsHide: true }).status === 0
  say('Getting the newest Underboss…')
  if (git(['pull', '-q', '--ff-only']) || (git(['fetch', '-q', 'origin']) && git(['reset', '-q', '--hard', 'FETCH_HEAD']))) ok('newest code fetched')
  else console.log("! Couldn't reach GitHub for the newest code; updating from the copy already on this computer.")
}

/** What a git command in `source` prints ('' when it fails). */
function gitOut(source, args) {
  if (!source || !fs.existsSync(path.join(source, '.git'))) return ''
  const r = spawnSync('git', ['-C', source, ...args], { encoding: 'utf8', timeout: 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  return r.status === 0 ? r.stdout.trim() : ''
}

/** True when the git clone `source` is behind GitHub (fetched just now). Offline or not a clone: false. */
function newerCodeOut(source) {
  if (!source || !fs.existsSync(path.join(source, '.git'))) return false
  const git = (args) => spawnSync('git', ['-C', source, ...args], { encoding: 'utf8', timeout: 60_000, windowsHide: true })
  if (git(['fetch', '-q', 'origin']).status !== 0) return false
  const behind = git(['rev-list', '--count', 'HEAD..FETCH_HEAD'])
  return behind.status === 0 && Number(behind.stdout.trim()) > 0
}

/**
 * Self-healing (Menawer, 2026-12-11: "the setup must notice a failure, try other ways and fix it without asking the
 * person to do anything technical, and only then report"). When Underboss doesn't answer and GitHub has newer code,
 * the fix may already be out (that night his PC crash-looped on a bug fixed hours before, and only a hand-typed update
 * brought it): get it, update with the NEW manager, and try again. Once per run (`UB_HEALING`); true = it answers now.
 */
async function healByUpdating() {
  if (process.env.UB_HEALING) return false
  const source = readConfig()?.source
  if (!newerCodeOut(source)) return false
  say('Underboss didn\'t start, and a newer version is out: getting it and trying again (a few minutes)…')
  pullSource(source)
  const manager = path.join(source, 'plugin', 'scripts', 'voice.mjs')
  if (!fs.existsSync(manager)) return false
  // Called from install(): hand our install lock to the update we start (it takes its own).
  const lock = path.join(HOME, 'install.lock')
  try {
    if (Number(fs.readFileSync(lock, 'utf8')) === process.pid) fs.rmSync(lock, { force: true })
  } catch {}
  const updated = run(NODE, [manager, 'update', '--no-open'], { env: { ...process.env, UB_HEALING: '1', UB_SELF_UPDATED: '1' }, cwd: HOME })
  return updated && (await waitFor(() => healthy(`${localUrl()}/healthz`), 30))
}

// Only what the bridge needs: no phone app, designs, evals, builds, dependencies or secrets.
const PARTS = ['server', 'web', 'coordinator', 'tools', 'bin']
const SKIP = new Set(['server/build', 'server/public', 'server/.env', 'server/tmp', 'web/dist', 'bin/ios'])
const skipped = (rel) => SKIP.has(rel) || /(^|\/)(node_modules|__pycache__|\.DS_Store)$/.test(rel) || rel.endsWith('.orig')

// The version that works, set aside until the new one is built. Before (2026-12-14), an update deleted it first: the
// build failed on three testers' Macs, and Underboss there could not have started again after a restart.
const PREVIOUS = path.join(HOME, 'previous')
const built = (dir) => fs.existsSync(path.join(dir, 'server', 'build', 'bin', 'server.js'))
/** Move a folder; on Windows a virus scanner can hold one for a moment, so it's tried for a few seconds. */
function move(from, to) {
  for (let tries = 0; ; tries++) {
    try {
      return fs.renameSync(from, to)
    } catch (e) {
      if (!WIN || tries >= 10) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    }
  }
}
const gone = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })

/**
 * Set the installed code aside, when it's a built one. If it can't be moved (Windows, a program still using a file),
 * everything stays where it was and this throws: deleting it piece by piece took the settings too (tried 2026-12-14).
 */
function setAside() {
  if (!built(BRIDGE)) return // keep what an interrupted update set aside, if any
  gone(PREVIOUS)
  fs.mkdirSync(PREVIOUS, { recursive: true })
  const moved = []
  try {
    for (const part of PARTS) {
      if (!fs.existsSync(path.join(BRIDGE, part))) continue
      move(path.join(BRIDGE, part), path.join(PREVIOUS, part))
      moved.push(part)
    }
  } catch (e) {
    for (const part of moved) move(path.join(PREVIOUS, part), path.join(BRIDGE, part))
    gone(PREVIOUS)
    throw e
  }
}

/** The new code didn't build: put the version that worked back, with its settings. False when there is none. */
function putBack() {
  if (!built(PREVIOUS)) return false
  try {
    for (const part of PARTS) {
      if (!fs.existsSync(path.join(PREVIOUS, part))) continue
      gone(path.join(BRIDGE, part))
      move(path.join(PREVIOUS, part), path.join(BRIDGE, part))
    }
    gone(PREVIOUS)
    return true
  } catch {
    return false
  }
}

/** Fresh copy of the code into ~/.voice/bridge, keeping its settings (server/.env) and data (storage/). */
function copyCode(source) {
  fs.mkdirSync(BRIDGE, { recursive: true })
  const envFile = [BRIDGE, PREVIOUS].map((d) => path.join(d, 'server', '.env')).find((f) => fs.existsSync(f))
  const keptEnv = envFile ? fs.readFileSync(envFile) : null
  setAside()
  for (const part of PARTS) {
    const to = path.join(BRIDGE, part)
    gone(to)
    fs.cpSync(path.join(source, part), to, {
      recursive: true,
      filter: (src) => !skipped(path.relative(source, src).split(path.sep).join('/')),
    })
  }
  if (keptEnv) fs.writeFileSync(path.join(BRIDGE, 'server', '.env'), keptEnv, { mode: 0o600 })
  fs.mkdirSync(path.join(BRIDGE, 'storage'), { recursive: true })
  // The coordinator's instructions name the folder they came from and the coordinator's own name.
  run(NODE, [path.join(BRIDGE, 'bin', 'localize.mjs')], { quiet: true })
}

// ---------------------------------------------------------------------------------------------
// Tools: cloudflared and Claude Code's command

function run(cmd, args, { quiet = false, env, cwd, log, timeout } = {}) {
  const out = log ? fs.openSync(log, 'a') : quiet ? 'ignore' : 'inherit'
  const r = spawnSync(cmd, args, { cwd: cwd ?? BRIDGE, env: env ?? scriptEnv(), stdio: ['ignore', out, out], timeout })
  if (log) fs.closeSync(out)
  return r.status === 0
}

const works = (bin, args = ['--version']) => {
  try {
    execFileSync(bin, args, { stdio: 'ignore', timeout: 20_000 })
    return true
  } catch {
    return false
  }
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()))
}

/** cloudflared (the tunnel that gives the bridge its https address), a private copy in ~/.voice/bin. */
async function ensureCloudflared() {
  if (process.env.VOICE_CLOUDFLARED && works(process.env.VOICE_CLOUDFLARED)) return process.env.VOICE_CLOUDFLARED
  const bin = path.join(HOME, 'bin', `cloudflared${EXE}`)
  if (works(bin)) return bin
  say('Downloading cloudflared (the secure tunnel to your phone)…')
  if (WIN) {
    // Cloudflare publishes a plain .exe for Windows (x64; Windows on ARM runs it too).
    fs.mkdirSync(path.dirname(bin), { recursive: true })
    await download('https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe', bin)
    if (!works(bin)) fail("cloudflared was downloaded but won't run on this PC.")
    ok('cloudflared ready')
    return bin
  }
  if (!MAC) fail('Underboss can be set up on a Mac or a Windows PC.')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-cf-'))
  await download(`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-${arch}.tgz`, path.join(tmp, 'cf.tgz'))
  execFileSync('tar', ['-xzf', path.join(tmp, 'cf.tgz'), '-C', tmp])
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.copyFileSync(path.join(tmp, 'cloudflared'), bin)
  fs.chmodSync(bin, 0o755)
  fs.rmSync(tmp, { recursive: true, force: true })
  if (!works(bin)) fail("cloudflared was downloaded but won't run on this Mac.")
  ok('cloudflared ready')
  return bin
}

/**
 * Claude Code's command-line `claude`: the bridge runs its coordinator with it in the background.
 * The desktop app doesn't put one on the PATH, so look in the usual places and install it
 * (Anthropic's installer, into ~/.local/bin, no admin) when it's missing.
 */
function findClaude() {
  const fromShell = () => {
    try {
      if (WIN) return execFileSync('where', ['claude'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).find((l) => /\.exe$/i.test(l.trim()))?.trim() ?? ''
      return execFileSync('/bin/sh', ['-lc', 'command -v claude'], { encoding: 'utf8', timeout: 10_000 }).trim()
    } catch {
      return ''
    }
  }
  const home = os.homedir()
  const candidates = WIN
    ? [process.env.VOICE_CLAUDE, path.join(home, '.local', 'bin', 'claude.exe'), path.join(HOME, 'bin', 'claude.exe'), fromShell()]
    : [process.env.VOICE_CLAUDE, path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude'), fromShell(), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  return candidates.find((c) => c && fs.existsSync(c) && works(c)) ?? ''
}

async function ensureClaude() {
  let claude = findClaude()
  if (!claude) {
    say("Installing Claude Code's command-line tool (Underboss's background helper runs on it)…")
    // Anthropic's installers put it in ~/.local/bin (claude.exe on Windows); neither needs admin.
    if (WIN) await installClaudeWindows()
    else run('/bin/bash', ['-c', 'curl -fsSL https://claude.ai/install.sh | bash'], { cwd: os.homedir(), timeout: 15 * 60_000 })
    claude = findClaude()
    if (!claude) fail("Couldn't install Claude Code's command-line tool. See https://code.claude.com/docs/en/setup")
  }
  return claude
}

/**
 * Claude Code on Windows, as Underboss's own copy in ~/.voice/bin (like its Node and cloudflared): the latest version
 * and its SHA-256 from Anthropic's release manifest, the same files install.ps1 uses, downloaded and checked by Node.
 * Not install.ps1 (2026-12-11, Menawer's PC, a network with only local IPv6 addresses): Windows PowerShell took
 * minutes over the 300 MB download, then `claude.exe install` couldn't fetch its version list ("Failed to fetch
 * version … after 3 attempts") and failed, while Node fetched the same file in 11 s.
 */
async function installClaudeWindows() {
  const base = 'https://downloads.claude.ai/claude-code-releases'
  const platform = process.arch === 'arm64' ? 'win32-arm64' : 'win32-x64'
  const get = async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    return res.text()
  }
  try {
    const version = (await get(`${base}/latest`)).trim()
    if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error("downloads.claude.ai didn't answer with a version (is it reachable from here?)")
    const checksum = JSON.parse(await get(`${base}/${version}/manifest.json`))?.platforms?.[platform]?.checksum
    if (!checksum) throw new Error(`no ${platform} build in Claude Code ${version}'s manifest`)
    const dir = path.join(HOME, 'bin')
    fs.mkdirSync(dir, { recursive: true })
    const exe = path.join(dir, 'claude.exe')
    const part = `${exe}.download`
    say(`Downloading Claude Code ${version} (about 300 MB)…`)
    await downloadWatched(`${base}/${version}/${platform}/claude.exe`, part)
    const actual = createHash('sha256').update(fs.readFileSync(part)).digest('hex')
    if (actual !== String(checksum).toLowerCase()) {
      fs.rmSync(part, { force: true })
      throw new Error("the download didn't match Claude Code's published checksum")
    }
    fs.renameSync(part, exe)
    if (!works(exe)) throw new Error(`${exe} was downloaded but won't run`)
    ok(`Claude Code ${version} ready`)
  } catch (e) {
    fail(`Couldn't install Claude Code's command-line tool: ${e.message}. See https://code.claude.com/docs/en/setup`)
  }
}

/** A big download to a file, given up when nothing arrives for a minute (rather than hanging the setup). */
async function downloadWatched(url, dest) {
  const ac = new AbortController()
  let timer = setTimeout(() => ac.abort(), 60_000)
  try {
    const res = await fetch(url, { redirect: 'follow', signal: ac.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    const out = fs.createWriteStream(dest)
    try {
      for await (const chunk of res.body) {
        clearTimeout(timer)
        timer = setTimeout(() => ac.abort(), 60_000)
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r))
      }
    } finally {
      await new Promise((r) => out.end(r))
    }
  } catch (e) {
    fs.rmSync(dest, { force: true })
    throw ac.signal.aborted ? new Error(`the download of ${url} stopped (nothing arrived for a minute)`) : e
  } finally {
    clearTimeout(timer)
  }
}

/**
 * `install --add-plugin` (2026-12-11; Menawer by voice: "anything Claude can do for them, let Claude do it"): the
 * invite page's "Open in Claude" message has Claude clone the repo into ~/.voice/src and run this from there, so the
 * person never adds the plugin by hand. Here it's added for their whole Claude account (the desktop app and the
 * terminal share it), so its hooks (permission prompts to the phone, restarting Underboss) and its commands work in
 * every new session. Only on that flag: a folder marketplace (this repo on Menawer's Mac) must never get a second,
 * user-wide copy next to its project one.
 */
/**
 * The person's own Underboss folder, ~/Underboss (2026-12-11; Menawer by voice: "the project folder must not be on the
 * Desktop: macOS protects it and its files can't be shown on the phone; don't make them choose a folder, give them a
 * ready one"). Their home folder isn't protected on a Mac (Desktop, Documents and Downloads are). The Underboss page
 * ends with a button that opens a Claude session in it. Never touches what's already there.
 */
function workFolder() {
  // Also on Windows since 16 Dec 2026 (Menawer by voice): it is where Underboss opens new sessions by default, one folder
  // each (server/app/services/new_session.ts underbossHome), right in their user folder: C:\\Users\\<them>\\Underboss.
  const dir = path.join(os.homedir(), 'Underboss')
  const mac = process.platform === 'darwin'
  try {
    fs.mkdirSync(dir, { recursive: true })
    const readme = path.join(dir, 'README.md')
    if (!fs.existsSync(readme))
      fs.writeFileSync(
        readme,
        '# Your Underboss folder\n\nNew sessions Underboss opens for you go here, one folder each. You can start your own Claude sessions here too (in the Claude app: Code, then this folder), and files Claude makes here can be shown on your phone.\n' +
          (mac ? '\nKeep your projects here or anywhere in your home folder rather than in Desktop, Documents or Downloads: your Mac locks those, so it keeps asking for permission and files there can\'t reach your phone.\n' : '')
      )
    ok(`your Underboss folder: ${dir}`)
  } catch (e) {
    console.log(`! Couldn't make ${dir}: ${e.message}`)
  }
}

function ensurePlugin(claude, source) {
  const name = pluginName()
  try {
    const list = JSON.parse(execFileSync(claude, ['plugin', 'list', '--json'], { encoding: 'utf8', timeout: 60_000, windowsHide: true, cwd: os.homedir(), stdio: ['ignore', 'pipe', 'ignore'] }))
    if (Array.isArray(list) && list.some((p) => String(p?.id ?? '').startsWith(`${name}@`))) return ok('the Underboss plugin is already in Claude')
  } catch {}
  let repo = 'careless10/underboss'
  try {
    const url = execFileSync('git', ['-C', source, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    repo = url.match(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1] ?? (url || repo)
  } catch {}
  say('Adding the Underboss plugin to Claude, for your whole account…')
  if (run(claude, ['plugin', 'install', name, '--marketplace', repo, '--scope', 'user'], { quiet: true, cwd: os.homedir(), env: process.env })) ok('Underboss plugin added to Claude (new sessions get it)')
  else console.log(`! Couldn't add the Underboss plugin to Claude by itself. Underboss still works; to add it later, ask Claude: "claude plugin install ${name} --marketplace ${repo}".`)
}

function claudeSignedIn(claude) {
  try {
    const out = execFileSync(claude, ['auth', 'status'], { encoding: 'utf8', timeout: 20_000 })
    return /"loggedIn"\s*:\s*true/.test(out)
  } catch {
    return false
  }
}

/** The environment every bridge script gets: Underboss's own Node first, the service names, the tools. */
function scriptEnv(c = readConfig()) {
  const dirs = [path.dirname(NODE), c?.claude ? path.dirname(c.claude) : '', ...(WIN ? [] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'])].filter(Boolean)
  // Windows keeps its PATH under "Path"; one key, or child processes may see the old one.
  const pathKey = WIN ? (Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path') : 'PATH'
  const base = { ...process.env }
  if (WIN) for (const k of Object.keys(base)) if (k.toUpperCase() === 'PATH' && k !== pathKey) delete base[k]
  return {
    ...base,
    [pathKey]: [...dirs, process.env[pathKey] ?? ''].join(path.delimiter),
    VOICE_HOME: HOME,
    VB_ROOT: BRIDGE,
    VOICE_MANAGER: SELF,
    VOICE_LABEL: c?.label ?? DEFAULT_LABELS.label,
    VOICE_TUNNEL_LABEL: c?.tunnelLabel ?? DEFAULT_LABELS.tunnelLabel,
    ...(c?.cloudflared ? { VOICE_CLOUDFLARED: c.cloudflared } : {}),
    ...(c?.claude ? { VOICE_CLAUDE: c.claude } : {}),
  }
}

// ---------------------------------------------------------------------------------------------
// Services

/** A script of the installed bridge, as it is on the disk now: an update replaces it while this runs. */
const bridgeScript = (name) => {
  const file = path.join(BRIDGE, 'bin', name)
  return import(`${pathToFileURL(file).href}?${fs.statSync(file).mtimeMs}`)
}
/** Windows' services (bin/win-service.mjs in the installed bridge): only after the code is copied. */
const winService = async () => bridgeScript('win-service.mjs')
/** Is the service running (Mac: loaded in launchd; Windows: its supervisor is alive)? */
async function loaded(label) {
  if (WIN) return Boolean((await winService().catch(() => null))?.running(label))
  return spawnSync('launchctl', ['print', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' }).status === 0
}
const plistOf = (label) => path.join(AGENTS, `${label}.plist`)
/** Set up to run in the background (a LaunchAgent, or Windows' saved service). */
const serviceMade = (label) => fs.existsSync(WIN ? path.join(HOME, 'run', `${label}.service.json`) : plistOf(label))
const serviceLog = (label) => (WIN ? path.join(LOGS, `${label}.log`) : `~/Library/Logs/${label}.log`)
/** Voice comes from the account's credit (relay) or the person's own Gemini key. */
const voiceReady = () => Boolean(envValue('GEMINI_API_KEY')) || (Boolean(envValue('VOICE_RELAY_URL')) && Boolean(envValue('VOICE_RELAY_TOKEN')))

async function healthy(url, ms = 2500) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(ms) })).ok
  } catch {
    return false
  }
}
const localUrl = () => `http://127.0.0.1:${envValue('PORT') || 3333}`

async function waitFor(check, seconds) {
  const end = Date.now() + seconds * 1000
  while (Date.now() < end) {
    if (await check()) return true
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

/**
 * The tunnel, and the address as the phone sees it. "Underboss is running" used to mean only this computer: a tester's
 * tunnel had stopped, an update said all was well, and the phone couldn't reach it (2026-12-14). So: start the tunnel if
 * it isn't running, look at the public address, and start it afresh once if that doesn't answer. Never fails the update.
 */
async function phoneCanReach() {
  const origin = envValue('PUBLIC_ORIGIN')
  const reached = (seconds) => waitFor(() => healthy(`${origin}/healthz`, 5000), seconds)
  // Its name can't be looked up from here (new, or this network hides it): that says nothing about the tunnel.
  const unseen = () => fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(5000) }).then(() => false, (e) => ['ENOTFOUND', 'EAI_AGAIN'].includes(e?.cause?.code))
  const tunnel = async (what) => (await bridgeScript('tunnel.mjs')).tunnel(what).catch((e) => `failed: ${e.message}`)
  const first = await tunnel('up')
  if (first !== 'none' && !(await reached(45))) {
    if (await unseen()) {
      console.log(`! This computer can't look up ${origin} itself yet, so it can't tell whether the phone reaches it. Your phone usually can.`)
      return false
    }
    say('The phone can\'t reach this computer yet; starting its connection again…')
    const again = await tunnel('restart')
    if (!(await reached(60))) {
      console.log(`! Not reachable at ${origin} yet. Underboss keeps trying by itself; the Underboss page shows when it's up.`)
      if (await healthy('https://www.cloudflare.com/cdn-cgi/trace', 5000)) report(`The phone can't reach this computer after a start (tunnel: ${first}, then ${again})`)
      return false
    }
  }
  if (first === 'none' && !(await reached(45))) {
    console.log(`! Not reachable at ${origin} yet. It can take a minute; the Underboss page shows when it's up.`)
    return false
  }
  ok(`and reachable from your phone at ${origin}`)
  return true
}

/** A first start can take minutes on a busy computer (a tester's Mac, 2026-12-13: an error at 90 s, up by itself a minute later). */
async function slowStart() {
  say('Still starting. The first time can take a few minutes; nothing to do…')
  return waitFor(() => healthy(`${localUrl()}/healthz`), 150)
}

async function start() {
  const c = readConfig()
  if (!c) fail('Underboss is not installed yet: run the setup first.')
  if (!/^https:\/\//.test(envValue('PUBLIC_ORIGIN'))) fail('Paste the invite code on the Underboss page first.')
  if (!voiceReady()) fail('Save the Gemini key on the Underboss page first.')
  if (await loaded(c.label)) {
    // Already loaded: never reinstall a running service (that would cut a call); just wait for it.
    say('Underboss is already set to run in the background; waiting for it to answer…')
  } else {
    say('Starting Underboss in the background (it also starts when you log in)…')
    if (!run(NODE, [path.join(BRIDGE, 'bin', 'install-service.mjs')])) fail('Starting the background service failed.')
  }
  if (!(await waitFor(() => healthy(`${localUrl()}/healthz`), 90)) && !(await healByUpdating()) && !(await slowStart())) {
    fail(`Underboss didn't answer within 4 minutes. Its log: ${serviceLog(c.label)}`)
  }
  ok(`Underboss is running on this computer (${localUrl()})`)
  await phoneCanReach()
}

/** SessionStart: load the LaunchAgents again if they were unloaded (they restart themselves otherwise). */
async function ensure() {
  const c = readConfig()
  // Mid-update there is no finished build to start (Windows, 2026-12-14: a new chat started it, and it stopped 3 times).
  if (!c || installing()) return
  const look = readJson(UPDATES)?.lookedAt ?? 0
  const starter = path.join(BRIDGE, 'bin', 'auto-update.mjs')
  if (fs.existsSync(starter) && (Date.now() - look > 2 * LOOK_EVERY_MS || (Date.now() - look > LOOK_EVERY_BROKEN_MS && !(await healthy(`${localUrl()}/healthz`, 4000))))) {
    spawnSync(NODE, [starter], { stdio: 'ignore', timeout: 10_000, windowsHide: true })
  }
  if (WIN) {
    const svc = await winService().catch(() => null)
    for (const label of [c.tunnelLabel, c.label]) if (svc && serviceMade(label) && !svc.running(label)) svc.start(label)
    return
  }
  if (!MAC) return
  for (const label of [c.tunnelLabel, c.label]) {
    if (fs.existsSync(plistOf(label)) && !(await loaded(label))) {
      spawnSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plistOf(label)], { stdio: 'ignore' })
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The Underboss page (bridge's bin/setup-page.mjs): setup steps, then status and pairing

async function pageUp() {
  try {
    const j = await (await fetch(`${PAGE_URL}/api/status`, { signal: AbortSignal.timeout(1500) })).json()
    return 'invite' in j
  } catch {
    return false
  }
}

function stopPage() {
  let pid = 0
  try {
    pid = Number(fs.readFileSync(path.join(HOME, 'page.pid'), 'utf8').trim() || 0)
  } catch {}
  if (pid) {
    try {
      process.kill(pid)
    } catch {}
  }
  fs.rmSync(path.join(HOME, 'page.pid'), { force: true })
}

async function page({ open = flag('--open') } = {}) {
  if (!readConfig()) fail('Underboss is not installed yet: run the setup first.')
  if (!(await pageUp())) {
    fs.mkdirSync(LOGS, { recursive: true })
    const pageArgs = [path.join(BRIDGE, 'bin', 'setup-page.mjs')]
    if (WIN) {
      // Through Task Scheduler (bin/win-service.mjs launch), so the page outlives the chat command that started it.
      // Only Underboss's own settings go with it (saved in VOICE_HOME/run), not the whole environment.
      const all = scriptEnv()
      const keys = ['VOICE_HOME', 'VB_ROOT', 'VOICE_MANAGER', 'VOICE_LABEL', 'VOICE_TUNNEL_LABEL', 'VOICE_CLOUDFLARED', 'VOICE_CLAUDE', 'VOICE_SETUP_PORT', 'UNDERBOSS_URL']
      const env = { PATH: Object.entries(all).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '', ...Object.fromEntries(keys.filter((k) => all[k]).map((k) => [k, all[k]])) }
      ;(await winService()).launch('underboss-page', NODE, pageArgs, { cwd: BRIDGE, env, log: path.join(LOGS, 'page.log') })
    } else {
      const out = fs.openSync(path.join(LOGS, 'page.log'), 'a')
      const child = spawn(NODE, pageArgs, { cwd: BRIDGE, env: scriptEnv(), detached: true, stdio: ['ignore', out, out] })
      fs.writeFileSync(path.join(HOME, 'page.pid'), String(child.pid))
      child.unref()
    }
    if (!(await waitFor(pageUp, 10))) fail(`The Underboss page didn't start. Its log: ${path.join(LOGS, 'page.log')}`)
  }
  // `--code K7P-4QX` (from /underboss:setup CODE): the page fills it in and connects by itself.
  const code = option('--code')?.trim()
  // `--pair` (from /underboss:pair): a sign-in code for a phone is on the page at once, nothing to click.
  const url = code && /^[A-Za-z0-9-]{6,12}$/.test(code) ? `${PAGE_URL}/?code=${encodeURIComponent(code)}` : flag('--pair') ? `${PAGE_URL}/?pair=1` : PAGE_URL
  ok(`Underboss page: ${url}`)
  if (open && !process.env.VOICE_NO_OPEN) {
    if (MAC) spawnSync('open', [url], { stdio: 'ignore' })
    // The default browser; the empty "" is start's window title.
    else if (WIN) spawnSync('cmd.exe', ['/c', 'start', '""', url], { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true })
  }
}

// ---------------------------------------------------------------------------------------------
// Commands

/** One install or update at a time (two at once would build into the same folder). */
// A setup that has held the lock this long is stuck (a whole first setup takes about 5 minutes): a new one stops it
// and carries on (2026-12-11: one hung on a download on Menawer's PC, and "try again" would have been refused).
const STUCK_INSTALL_MS = 15 * 60_000

/** The command line of a running process, or '' (gone, or can't tell). */
function commandOf(pid) {
  try {
    if (WIN) {
      return execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    }
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

function lockInstall() {
  const lock = path.join(HOME, 'install.lock')
  fs.mkdirSync(HOME, { recursive: true })
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'))
    if (pid && pid !== process.pid) {
      process.kill(pid, 0) // throws when that install is gone
      const age = Date.now() - fs.statSync(lock).mtimeMs
      // Only ever stop a process that really is an Underboss setup (a process id can be reused).
      if (age > STUCK_INSTALL_MS && /voice\.mjs/.test(commandOf(pid))) {
        say(`An earlier setup has been stuck for ${Math.round(age / 60_000)} minutes; stopping it and starting again…`)
        if (WIN) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        else process.kill(pid, 'SIGTERM')
      } else {
        fail('Underboss is already being set up or updated on this computer. Wait for that to finish, then try again.')
      }
    }
  } catch (e) {
    if (e?.code === 'UB_FAIL') throw e
  }
  fs.writeFileSync(lock, String(process.pid))
  process.on('exit', () => fs.rmSync(lock, { force: true }))
}

async function install({ updating = false } = {}) {
  if (!MAC && !WIN) fail('Underboss can be set up on a Mac or a Windows PC.')
  lockInstall()
  const source = findSource()
  if (updating && !process.env.UB_NO_PULL) pullSource(source)
  fs.mkdirSync(LOGS, { recursive: true })
  const previous = readConfig() ?? {}
  // Said first, in plain words, so whoever reads the output (often Claude) knows a second run is expected (16 Dec 2026).
  if (!updating && previous.installedAt) say('Underboss is already on this computer: checking it and bringing it up to date. Its settings and the phone connection are kept.')
  const cloudflared = await ensureCloudflared()
  const claude = await ensureClaude()
  const config = {
    ...DEFAULT_LABELS,
    ...previous,
    version: 1,
    pluginVersion: pluginVersion(),
    home: HOME,
    bridge: BRIDGE,
    node: NODE,
    cloudflared,
    claude,
    source,
    commit: gitOut(source, ['rev-parse', 'HEAD']) || undefined,
    installedAt: previous.installedAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  writeConfig(config)
  // Windows won't replace files a running program has open (the bridge's native modules), so an update stops the
  // bridge first and starts it again after the build.
  const stoppedForUpdate = WIN && (await loaded(config.label))
  if (stoppedForUpdate) {
    say('Stopping Underboss while its code is replaced…')
    ;(await winService()).stop(config.label)
  }
  say(`Copying Underboss's code from ${source}`)
  const keepOld = async () => {
    if (!putBack() && !built(BRIDGE)) return
    writeConfig(previous)
    if (stoppedForUpdate) (await winService()).start(config.label)
    console.log(`! Underboss ${previous.pluginVersion ?? ''} stays in place.`)
  }
  try {
    copyCode(source)
  } catch (e) {
    await keepOld()
    fail(`Copying the new code failed: ${e.message}`)
  }
  say('Building Underboss (the first time takes a few minutes)…')
  const log = path.join(LOGS, 'build.log')
  fs.writeFileSync(log, `build ${new Date().toISOString()}\n`)
  if (!run(NODE, [path.join(BRIDGE, 'bin', 'build.mjs')], { log })) {
    const tail = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-25).join('\n')
    await keepOld()
    fail(`The build failed. Last lines of ${log}:\n${tail}`)
  }
  ok('built')
  gone(PREVIOUS)
  // Speech models (end-of-turn and voice detection). Optional: Underboss works without them.
  for (const script of ['get-smart-turn.mjs', 'get-silero-vad.mjs']) {
    if (!run(NODE, [path.join(BRIDGE, 'bin', script)], { log })) console.log(`! ${script} failed (optional; see ${log})`)
  }
  if (flag('--add-plugin')) ensurePlugin(claude, source)
  if (updating && !process.env.UB_AUTO) refreshPlugin(claude)
  const signedIn = claudeSignedIn(claude)
  if (!signedIn) {
    console.log(`! Claude Code's command-line tool isn't signed in. Underboss's helper needs it: open the Underboss page for the one step.`)
  }
  ok(`Underboss ${pluginVersion()} installed in ${HOME}`)
  workFolder()

  const connected = /^https:\/\//.test(envValue('PUBLIC_ORIGIN')) && voiceReady()
  if (connected && serviceMade(config.label)) {
    say('Restarting Underboss with the new code…')
    if (WIN) (await winService()).start(config.label)
    else spawnSync('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${config.label}`], { stdio: 'ignore' })
    if ((await waitFor(() => healthy(`${localUrl()}/healthz`), 90)) || (await healByUpdating()) || (await slowStart())) {
      ok('Underboss is running')
      await phoneCanReach()
    }
    else {
      attachLog(serviceLog(config.label), { errorsOnly: true })
      fail(`Underboss didn't come back within 4 minutes. Its log: ${serviceLog(config.label)}`)
    }
  } else if (stoppedForUpdate) (await winService()).start(config.label)
  // A running page would serve the old code: restart it. A first install (or one not connected
  // yet) opens it for the next steps; an update just brings the status page back.
  const pageWasUp = await pageUp()
  if (fs.existsSync(path.join(HOME, 'page.pid'))) stopPage()
  if (!updating || !connected) {
    await page({ open: !flag('--no-open') })
    // The last lines are what Claude passes on in the chat, so they say plainly what the person does next.
    if (!connected) {
      console.log('')
      console.log('Next: the Underboss page is open in your browser. Follow it there, one step at a time:')
      console.log(`  • it connects your invite by itself${signedIn ? '' : '\n  • it asks you to sign in to Claude once (click "Sign in to Claude", then "Authorize")'}`)
      console.log('  • then it shows a QR code: on your phone, open the Underboss app, tap "Scan QR code" and point it at the screen.')
    }
  } else if (pageWasUp) await page({ open: false })
}

/**
 * The plugin's own copy in Claude (its skills and hooks). Claude Code leaves automatic updates off for plugins that
 * don't come from Anthropic, and a marketplace can't turn them on, so Underboss refreshes its own plugin with Claude's
 * own commands. New chats get it; open ones keep the old copy. Never stops an update.
 */
function refreshPlugin(claude) {
  const ask = (args) => {
    const r = spawnSync(claude, args, { encoding: 'utf8', timeout: 180_000, windowsHide: true, cwd: os.homedir(), stdio: ['ignore', 'pipe', 'ignore'] })
    return r.status === 0 ? r.stdout : null
  }
  try {
    const mine = () => JSON.parse(ask(['plugin', 'list', '--json']) ?? '[]').find((p) => String(p?.id ?? '').startsWith(`${pluginName()}@`) && p.scope === 'user')
    const before = mine()
    if (!before) return null
    ask(['plugin', 'marketplace', 'update', before.id.split('@')[1]])
    ask(['plugin', 'update', before.id, '--scope', 'user'])
    const now = mine()?.version
    if (now && now !== before.version) ok(`the Underboss plugin in Claude is now ${now} (new chats use it)`)
    return now ?? null
  } catch {
    return null
  }
}

/** Is an install or update running right now? (An old lock: the computer went off, and its process id may be another program's now.) */
function installing() {
  const lock = path.join(HOME, 'install.lock')
  try {
    process.kill(Number(fs.readFileSync(lock, 'utf8')), 0)
    return Date.now() - fs.statSync(lock).mtimeMs < STUCK_INSTALL_MS
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

/** Nobody is using Underboss: no call, no app on screen, nothing being answered, for the last few minutes. */
async function nobodyUsingIt() {
  try {
    const token = fs.readFileSync(path.join(BRIDGE, 'storage', 'local-token'), 'utf8').trim()
    const r = await fetch(`${localUrl()}/local/status`, { headers: { 'x-local-token': token }, signal: AbortSignal.timeout(4000) })
    return r.ok && (await r.json()).quiet === true
  } catch {
    return false
  }
}

const UPDATES = path.join(HOME, 'auto-update.json')
const LOOK_EVERY_MS = 12 * 3_600_000
const LOOK_EVERY_BROKEN_MS = 3_600_000
/**
 * Underboss keeps itself up to date, with nothing for the person to do (Menawer by voice, 2026-12-12). Twice a day the
 * running bridge starts this in the background (bin/auto-update.mjs), and so does a new Claude chat when the last look
 * is old or Underboss isn't answering (`ensure`). A version that differs from the installed one is fetched and
 * installed with ITS manager, only while nobody is using Underboss. If it doesn't come up, the version that worked is
 * put back and that one is skipped until the next is out (a build that failed left everything in place: three tries); the failure reaches underbossai.com like any other.
 * Then the plugin inside Claude is refreshed. Off: "autoUpdate": false in config.json, or UB_AUTO_UPDATE=off.
 */
async function autoUpdate() {
  const c = readConfig()
  if (!c?.source || c.autoUpdate === false || process.env.UB_AUTO_UPDATE === 'off') return
  // Only a finished setup: before that the person is in the middle of it.
  if (!/^https:\/\//.test(envValue('PUBLIC_ORIGIN')) || !voiceReady() || !serviceMade(c.label) || installing()) return
  const seen = readJson(UPDATES) ?? {}
  const note = (o) => fs.writeFileSync(UPDATES, JSON.stringify(Object.assign(seen, o), null, 2) + '\n')
  const up = await healthy(`${localUrl()}/healthz`, 5000)
  if (!flag('--now') && Date.now() - (seen.lookedAt ?? 0) < (up ? LOOK_EVERY_MS : LOOK_EVERY_BROKEN_MS)) return
  // In use: leave without noting a look, so the next ask (minutes later) tries again. --asked: the person asked for it.
  if (up && !flag('--asked') && !(await nobodyUsingIt())) return
  note({ lookedAt: Date.now(), result: undefined }) // the last look's result would read as this one's (asked_update.ts)
  const git = (args) => spawnSync('git', ['-C', c.source, ...args], { stdio: 'ignore', timeout: 120_000, windowsHide: true }).status === 0
  if (!git(['fetch', '-q', 'origin'])) return note({ result: "couldn't reach GitHub" })
  let newest = ''
  try {
    newest = JSON.parse(gitOut(c.source, ['show', 'FETCH_HEAD:plugin/.claude-plugin/plugin.json'])).version
  } catch {}
  if (!newest) return note({ result: "couldn't read the newest version" })
  // Not built: an update that was cut off halfway (the computer went off); config.json already names the new version.
  if ((newest !== c.pluginVersion && (newest !== seen.skip || flag('--asked'))) || !built(BRIDGE)) {
    const good = c.commit || gitOut(c.source, ['rev-parse', 'HEAD'])
    const manager = path.join(c.source, 'plugin', 'scripts', 'voice.mjs')
    const log = path.join(LOGS, 'update.log')
    const env = { ...process.env, UB_AUTO: '1', UB_SELF_UPDATED: '1', UB_HEALING: '1', UB_NO_PULL: '1' }
    const put = async (commit) => {
      if (!git(['reset', '-q', '--hard', commit])) return false
      const r = spawnSync(NODE, [manager, 'update', '--no-open'], { env, cwd: HOME, windowsHide: true, stdio: ['ignore', fs.openSync(log, 'a'), fs.openSync(log, 'a')] })
      return r.status === 0 && (await waitFor(() => healthy(`${localUrl()}/healthz`), 30))
    }
    fs.mkdirSync(LOGS, { recursive: true })
    fs.appendFileSync(log, `--- ${new Date().toISOString()} ${c.pluginVersion} → ${newest}\n`)
    say(`Updating Underboss ${c.pluginVersion} → ${newest}…`)
    if (await put('FETCH_HEAD')) note({ result: `updated to ${newest}`, updatedAt: Date.now(), from: c.pluginVersion, skip: undefined, failed: undefined })
    else {
      fs.appendFileSync(log, `--- ${newest} didn't work; putting ${c.pluginVersion} back\n`)
      // A build that failed left the old version in place (putBack); anything else: install the old one again.
      const kept = readConfig()?.pluginVersion === c.pluginVersion && built(BRIDGE) && (await waitFor(() => healthy(`${localUrl()}/healthz`), 90))
      if (kept && good) git(['reset', '-q', '--hard', good])
      const back = kept || (good ? await put(good) : false)
      // A failure that changed nothing (the network went away mid-build) is tried again at the next looks, three times in all.
      const times = seen.failed?.version === newest ? seen.failed.times + 1 : 1
      note({ failed: { version: newest, times }, skip: kept && times < 3 ? undefined : newest, result: `${newest} didn't work; ${back ? `${c.pluginVersion} is back` : 'and the old one did not come back'}` })
      say(`Automatic update from ${c.pluginVersion} to ${newest}`)
      attachLog(log, { lines: 30 })
      attachLog(serviceLog(c.label), { errorsOnly: true, lines: 20 })
      fail(`${newest} didn't start here; ${back ? 'went back to the version that worked' : 'going back failed too'}`)
    }
  } else note({ result: newest === c.pluginVersion ? `${newest} is the newest` : `${newest} is skipped (it didn't work here)` })
  note({ plugin: refreshPlugin(c.claude) ?? undefined })
}

async function status() {
  const c = readConfig()
  if (!c) {
    console.log('Underboss is not installed on this computer. Run the setup (/underboss:setup).')
    return
  }
  const origin = envValue('PUBLIC_ORIGIN')
  const lines = [
    [`installed`, `${c.pluginVersion} in ${HOME}`],
    ['address', origin || 'not connected yet (paste the invite code on the Underboss page)'],
    ['voice', envValue('VOICE_RELAY_TOKEN') ? 'voice credit (Underboss account)' : envValue('GEMINI_API_KEY') ? 'own Gemini key' : 'missing'],
    ['bridge service', (await loaded(c.label)) ? 'loaded' : 'not loaded'],
    ['bridge', (await healthy(`${localUrl()}/healthz`)) ? `answering on ${localUrl()}` : 'not answering'],
    ['tunnel service', (await loaded(c.tunnelLabel)) ? 'loaded' : 'not loaded'],
    ['from the phone', origin ? ((await healthy(`${origin}/healthz`, 6000)) ? 'reachable' : 'NOT reachable') : '-'],
    ['Claude command', c.claude ? `${c.claude}${claudeSignedIn(c.claude) ? '' : ' (NOT signed in)'}` : 'missing'],
    ['updates', c.autoUpdate === false ? 'automatic updates are off' : `automatic${readJson(UPDATES)?.lookedAt ? `, last looked ${new Date(readJson(UPDATES).lookedAt).toLocaleString()}: ${readJson(UPDATES).result ?? ''}` : ''}`],
    ['Underboss page', (await pageUp()) ? PAGE_URL : 'closed (open it with /underboss:status)'],
  ]
  for (const [k, v] of lines) console.log(`${k.padEnd(15)} ${v}`)
}

async function uninstall() {
  const c = readConfig() ?? DEFAULT_LABELS
  // The WhatsApp add-on, when they turned it on: their phone forgets this computer and the chats kept here go.
  if (!flag('--keep-files') && fs.existsSync(path.join(BRIDGE, 'storage', 'whatsapp', 'config.json'))) {
    try {
      const token = fs.readFileSync(path.join(BRIDGE, 'storage', 'local-token'), 'utf8').trim()
      const r = await fetch(`${localUrl()}/local/whatsapp`, { method: 'POST', headers: { 'x-local-token': token, 'content-type': 'application/json' }, body: '{"op":"remove"}', signal: AbortSignal.timeout(30_000) })
      if (!r.ok) throw new Error(String(r.status))
      ok('disconnected WhatsApp')
    } catch {
      console.log("Couldn't disconnect WhatsApp. On the phone: WhatsApp, Settings, Linked devices, tap this computer, Log out.")
    }
  }
  const svc = WIN ? await winService().catch(() => null) : null
  for (const label of [c.label, c.tunnelLabel]) {
    if (WIN) svc?.remove(label)
    else {
      spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' })
      fs.rmSync(plistOf(label), { force: true })
    }
    ok(`stopped and removed ${label}`)
  }
  if (fs.existsSync(path.join(HOME, 'page.pid'))) stopPage()
  if (flag('--keep-files')) ok(`kept ${HOME}`)
  else if (WIN) {
    // This very script runs on VOICE_HOME's node.exe, which Windows won't delete while it runs: remove the rest
    // now and the folder a few seconds after this exits.
    await new Promise((r) => setTimeout(r, 1500)) // let the stopped services let go of their files
    for (const name of fs.readdirSync(HOME)) if (name !== 'node') fs.rmSync(path.join(HOME, name), { recursive: true, force: true })
    spawn('cmd.exe', ['/c', `ping -n 4 127.0.0.1 >nul & rmdir /s /q "${HOME}"`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref()
    ok(`removed ${HOME}`)
  } else {
    fs.rmSync(HOME, { recursive: true, force: true })
    ok(`removed ${HOME}`)
  }
  console.log('To remove the plugin itself: /plugin (or + › Plugins › Manage plugins in the desktop app).')
}

// The Underboss page runs this when Claude's command-line tool is still missing 90 s after it first looked
// (setup-page.mjs healClaude, 2026-12-12): installs it the usual way and records where it is.
async function claudeCommand() {
  const claude = await ensureClaude()
  const config = readConfig()
  if (config && config.claude !== claude) writeConfig({ ...config, claude })
  ok(`Claude Code's command-line tool: ${claude}`)
}

const commands = {
  claude: claudeCommand,
  install: () => install(),
  update: () => install({ updating: true }),
  page: () => page(),
  start,
  ensure,
  'auto-update': autoUpdate,
  status,
  uninstall,
}
const cmd = commands[process.argv[2]]
if (!cmd) {
  console.log('Usage: voice.sh install | page [--open] | start | status | update | uninstall [--keep-files]')
  process.exit(process.argv[2] ? 1 : 0)
}
await cmd()
