#!/usr/bin/env node
// Underboss's manager for the Claude Code plugin. The plugin's skills run it through voice.sh, which
// supplies a private Node.js 22, so nothing here needs a terminal, Homebrew or an admin password:
// it works the same from the Claude desktop app's Code tab as from the CLI.
//
//   install [--source <folder>]   copy the bridge into ~/.voice/bridge, build it, get cloudflared and
//                                 Claude Code's command, then open the Underboss page (invite, key, QR)
//   page [--open] [--code CODE]   start the Underboss page (setup until done, then status and pairing);
//                                 --code (also on install) fills in the underbossai.com invite code
//   start                         start the bridge as a background service (the page does this)
//   ensure                        restart the services if they aren't loaded (SessionStart hook)
//   status                        is everything running?
//   update [--source <folder>]    copy and build the newest code, keep settings, restart
//   uninstall [--keep-files]      stop and remove the services and ~/.voice
//
// Everything lives in VOICE_HOME (default ~/.voice): node/, bin/cloudflared, bridge/ (the code,
// its server/.env and storage/), tunnel.token, logs/, config.json. The background services are
// LaunchAgents app.voice.bridge and app.voice.tunnel, so they never collide with a bridge set up
// by hand (local.voice-bridge). Secrets are never printed.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
const DEFAULT_LABELS = { label: 'app.voice.bridge', tunnelLabel: 'app.voice.tunnel' }

const say = (s) => console.log(`› ${s}`)
const ok = (s) => console.log(`✓ ${s}`)
function fail(s) {
  console.error(`✗ ${s}`)
  process.exit(1)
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

// Only what the bridge needs: no phone app, designs, evals, builds, dependencies or secrets.
const PARTS = ['server', 'web', 'coordinator', 'tools', 'bin']
const SKIP = new Set(['server/build', 'server/public', 'server/.env', 'server/tmp', 'web/dist', 'bin/ios'])
const skipped = (rel) => SKIP.has(rel) || /(^|\/)(node_modules|__pycache__|\.DS_Store)$/.test(rel) || rel.endsWith('.orig')

/** Fresh copy of the code into ~/.voice/bridge, keeping its settings (server/.env) and data (storage/). */
function copyCode(source) {
  fs.mkdirSync(BRIDGE, { recursive: true })
  const envFile = path.join(BRIDGE, 'server', '.env')
  const keptEnv = fs.existsSync(envFile) ? fs.readFileSync(envFile) : null
  for (const part of PARTS) {
    const to = path.join(BRIDGE, part)
    fs.rmSync(to, { recursive: true, force: true })
    fs.cpSync(path.join(source, part), to, {
      recursive: true,
      filter: (src) => !skipped(path.relative(source, src).split(path.sep).join('/')),
    })
  }
  if (keptEnv) fs.writeFileSync(envFile, keptEnv, { mode: 0o600 })
  fs.mkdirSync(path.join(BRIDGE, 'storage'), { recursive: true })
  // The coordinator's instructions name the folder they came from and the coordinator's own name.
  run(NODE, [path.join(BRIDGE, 'bin', 'localize.mjs')], { quiet: true })
}

// ---------------------------------------------------------------------------------------------
// Tools: cloudflared and Claude Code's command

function run(cmd, args, { quiet = false, env, cwd, log } = {}) {
  const out = log ? fs.openSync(log, 'a') : quiet ? 'ignore' : 'inherit'
  const r = spawnSync(cmd, args, { cwd: cwd ?? BRIDGE, env: env ?? scriptEnv(), stdio: ['ignore', out, out] })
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
  const bin = path.join(HOME, 'bin', 'cloudflared')
  if (works(bin)) return bin
  if (!MAC) fail('Underboss can be set up on a Mac for now.')
  say('Downloading cloudflared (the secure tunnel to your phone)…')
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
      return execFileSync('/bin/sh', ['-lc', 'command -v claude'], { encoding: 'utf8', timeout: 10_000 }).trim()
    } catch {
      return ''
    }
  }
  const home = os.homedir()
  const candidates = [process.env.VOICE_CLAUDE, path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude'), fromShell(), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  return candidates.find((c) => c && fs.existsSync(c) && works(c)) ?? ''
}

function ensureClaude() {
  let claude = findClaude()
  if (!claude) {
    say("Installing Claude Code's command-line tool (Underboss's background helper runs on it)…")
    run('/bin/bash', ['-c', 'curl -fsSL https://claude.ai/install.sh | bash'], { cwd: os.homedir() })
    claude = findClaude()
    if (!claude) fail("Couldn't install Claude Code's command-line tool. See https://code.claude.com/docs/en/setup")
  }
  return claude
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
  const dirs = [path.dirname(NODE), c?.claude ? path.dirname(c.claude) : '', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter(Boolean)
  return {
    ...process.env,
    PATH: [...dirs, process.env.PATH ?? ''].join(':'),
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

const loaded = (label) => spawnSync('launchctl', ['print', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' }).status === 0
const plistOf = (label) => path.join(AGENTS, `${label}.plist`)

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

async function start() {
  const c = readConfig()
  if (!c) fail('Underboss is not installed yet: run the setup first.')
  if (!/^https:\/\//.test(envValue('PUBLIC_ORIGIN'))) fail('Paste the invite code on the Underboss page first.')
  if (!envValue('GEMINI_API_KEY')) fail('Save the Gemini key on the Underboss page first.')
  if (loaded(c.label)) {
    // Already loaded: never reinstall a running service (that would cut a call); just wait for it.
    say('Underboss is already set to run in the background; waiting for it to answer…')
  } else {
    say('Starting Underboss in the background (it also starts when you log in)…')
    if (!run(NODE, [path.join(BRIDGE, 'bin', 'install-service.mjs')])) fail('Starting the background service failed.')
  }
  if (!(await waitFor(() => healthy(`${localUrl()}/healthz`), 90))) {
    fail(`Underboss didn't answer within 90 s. Its log: ~/Library/Logs/${c.label}.log`)
  }
  ok(`Underboss is running on this computer (${localUrl()})`)
  const origin = envValue('PUBLIC_ORIGIN')
  if (await waitFor(() => healthy(`${origin}/healthz`, 5000), 45)) ok(`and reachable from your phone at ${origin}`)
  else console.log(`! Not reachable at ${origin} yet. The tunnel can take a minute; the Underboss page shows when it's up.`)
}

/** SessionStart: load the LaunchAgents again if they were unloaded (they restart themselves otherwise). */
function ensure() {
  const c = readConfig()
  if (!c || !MAC) return
  for (const label of [c.tunnelLabel, c.label]) {
    if (fs.existsSync(plistOf(label)) && !loaded(label)) {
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
  const pid = Number(fs.readFileSync(path.join(HOME, 'page.pid'), 'utf8').trim() || 0)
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
    const out = fs.openSync(path.join(LOGS, 'page.log'), 'a')
    const child = spawn(NODE, [path.join(BRIDGE, 'bin', 'setup-page.mjs')], { cwd: BRIDGE, env: scriptEnv(), detached: true, stdio: ['ignore', out, out] })
    fs.writeFileSync(path.join(HOME, 'page.pid'), String(child.pid))
    child.unref()
    if (!(await waitFor(pageUp, 10))) fail(`The Underboss page didn't start. Its log: ${path.join(LOGS, 'page.log')}`)
  }
  // `--code K7P-4QX` (from /underboss:setup CODE): the page fills it in and connects by itself.
  const code = arg('--code')?.trim()
  const url = code && /^[A-Za-z0-9-]{6,12}$/.test(code) ? `${PAGE_URL}/?code=${encodeURIComponent(code)}` : PAGE_URL
  ok(`Underboss page: ${url}`)
  if (open && MAC && !process.env.VOICE_NO_OPEN) spawnSync('open', [url], { stdio: 'ignore' })
}

// ---------------------------------------------------------------------------------------------
// Commands

/** One install or update at a time (two at once would build into the same folder). */
function lockInstall() {
  const lock = path.join(HOME, 'install.lock')
  fs.mkdirSync(HOME, { recursive: true })
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'))
    if (pid && pid !== process.pid) {
      process.kill(pid, 0) // throws when that install is gone
      fail('Underboss is already being set up or updated on this computer. Wait for that to finish, then try again.')
    }
  } catch {}
  fs.writeFileSync(lock, String(process.pid))
  process.on('exit', () => fs.rmSync(lock, { force: true }))
}

async function install({ updating = false } = {}) {
  if (!MAC) fail('Underboss can be set up on a Mac for now (Windows is coming).')
  lockInstall()
  const source = findSource()
  fs.mkdirSync(LOGS, { recursive: true })
  const previous = readConfig() ?? {}
  const cloudflared = await ensureCloudflared()
  const claude = ensureClaude()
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
    installedAt: previous.installedAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  writeConfig(config)
  say(`Copying Underboss's code from ${source}`)
  copyCode(source)
  say('Building Underboss (the first time takes a few minutes)…')
  const log = path.join(LOGS, 'build.log')
  fs.writeFileSync(log, `build ${new Date().toISOString()}\n`)
  if (!run(NODE, [path.join(BRIDGE, 'bin', 'build.mjs')], { log })) {
    const tail = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-25).join('\n')
    fail(`The build failed. Last lines of ${log}:\n${tail}`)
  }
  ok('built')
  // Speech models (end-of-turn and voice detection). Optional: Underboss works without them.
  for (const script of ['get-smart-turn.mjs', 'get-silero-vad.mjs']) {
    if (!run(NODE, [path.join(BRIDGE, 'bin', script)], { log })) console.log(`! ${script} failed (optional; see ${log})`)
  }
  if (!claudeSignedIn(claude)) {
    console.log(`! Claude Code's command-line tool isn't signed in. Underboss's helper needs it: open the Underboss page for the one step.`)
  }
  ok(`Underboss ${pluginVersion()} installed in ${HOME}`)

  const connected = /^https:\/\//.test(envValue('PUBLIC_ORIGIN')) && Boolean(envValue('GEMINI_API_KEY'))
  if (connected && fs.existsSync(plistOf(config.label))) {
    say('Restarting Underboss with the new code…')
    spawnSync('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${config.label}`], { stdio: 'ignore' })
    if (await waitFor(() => healthy(`${localUrl()}/healthz`), 90)) ok('Underboss is running')
    else fail(`Underboss didn't come back within 90 s. Its log: ~/Library/Logs/${config.label}.log`)
  }
  // A running page would serve the old code: restart it. A first install (or one not connected
  // yet) opens it for the next steps; an update just brings the status page back.
  const pageWasUp = await pageUp()
  if (fs.existsSync(path.join(HOME, 'page.pid'))) stopPage()
  if (!updating || !connected) await page({ open: !flag('--no-open') })
  else if (pageWasUp) await page({ open: false })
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
    ['Gemini key', envValue('GEMINI_API_KEY') ? 'saved' : 'missing'],
    ['bridge service', loaded(c.label) ? 'loaded' : 'not loaded'],
    ['bridge', (await healthy(`${localUrl()}/healthz`)) ? `answering on ${localUrl()}` : 'not answering'],
    ['tunnel service', loaded(c.tunnelLabel) ? 'loaded' : 'not loaded'],
    ['from the phone', origin ? ((await healthy(`${origin}/healthz`, 6000)) ? 'reachable' : 'NOT reachable') : '-'],
    ['Claude command', c.claude ? `${c.claude}${claudeSignedIn(c.claude) ? '' : ' (NOT signed in)'}` : 'missing'],
    ['Underboss page', (await pageUp()) ? PAGE_URL : 'closed (open it with /underboss:status)'],
  ]
  for (const [k, v] of lines) console.log(`${k.padEnd(15)} ${v}`)
}

function uninstall() {
  const c = readConfig() ?? DEFAULT_LABELS
  for (const label of [c.label, c.tunnelLabel]) {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' })
    fs.rmSync(plistOf(label), { force: true })
    ok(`stopped and removed ${label}`)
  }
  if (fs.existsSync(path.join(HOME, 'page.pid'))) stopPage()
  if (flag('--keep-files')) ok(`kept ${HOME}`)
  else {
    fs.rmSync(HOME, { recursive: true, force: true })
    ok(`removed ${HOME}`)
  }
  console.log('To remove the plugin itself: /plugin (or + › Plugins › Manage plugins in the desktop app).')
}

const commands = {
  install: () => install(),
  update: () => install({ updating: true }),
  page: () => page(),
  start,
  ensure,
  status,
  uninstall,
}
const cmd = commands[process.argv[2]]
if (!cmd) {
  console.log('Usage: voice.sh install | page [--open] | start | status | update | uninstall [--keep-files]')
  process.exit(process.argv[2] ? 1 : 0)
}
await cmd()
