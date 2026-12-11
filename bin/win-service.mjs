#!/usr/bin/env node
// Underboss's background services on Windows (2026-12-11; Menawer by voice: "make Underboss setup work on Windows
// too"), the counterpart of the Mac's LaunchAgents, with no admin password:
//   - a hidden starter in the user's Startup folder (`Underboss <label>.vbs`) runs this file at sign-in as a small
//     supervisor: it starts the command, restarts it 10 s after it stops (launchd's KeepAlive + ThrottleInterval),
//     and keeps its own pid and the child's in VOICE_HOME/run/<label>.json;
//   - "start now" goes through Task Scheduler (a per-user task that never fires by itself, run on demand), so the
//     service is not a child of the Claude app or of the setup page and outlives them; wscript is the fallback.
//   - launch() runs a command once the same way (the Underboss page, started from a chat command).
// What to run is saved in VOICE_HOME/run/<label>.service.json; output goes to VOICE_HOME/logs/<label>.log. Only the
// environment it's given is saved there (PATH and Underboss's own settings), never the caller's whole environment.
//
//   node bin/win-service.mjs run <label>       the supervisor (the starter runs this)
//   node bin/win-service.mjs once <name>       run a launch() command once
//   node bin/win-service.mjs status <label>    running or not
//   node bin/win-service.mjs stop <label>      stop it (it starts again at the next sign-in)
//   node bin/win-service.mjs remove <label>    stop it and remove the starter and its task
// As a module: install(label, command, args, { cwd, env }), start, stop, restart, remove, running, logFile, launch.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const HOME = process.env.VOICE_HOME || path.join(os.homedir(), '.voice')
const RUN = path.join(HOME, 'run')
const LOGS = path.join(HOME, 'logs')
const RESTART_MS = 10_000
const LOG_MAX = 10 * 1024 * 1024

const startupDir = () =>
  path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
const specFile = (label) => path.join(RUN, `${label}.service.json`)
const pidFile = (label) => path.join(RUN, `${label}.json`)
const starterFile = (label) => path.join(startupDir(), `Underboss ${label}.vbs`)
const taskName = (label) => `Underboss ${label}`
export const logFile = (label) => path.join(LOGS, `${label}.log`)

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
const alive = (pid) => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
const kill = (pid) => {
  if (!pid) return
  // /T takes the child with it (Windows doesn't end a process's children by itself).
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
}
const vbsQuote = (s) => `"${s.replaceAll('"', '""')}"`
/** A .vbs that runs `node win-service.mjs <mode> <name>` with no window (0 = hidden; False = don't wait). */
const starterText = (mode, name) => `CreateObject("WScript.Shell").Run ${vbsQuote(`${vbsQuote(process.execPath)} ${vbsQuote(SELF)} ${mode} ${name}`)}, 0, False\r\n`

/** The environment for a child: this one plus the saved one, with one PATH key (Windows keeps it as "Path"). */
function mergeEnv(saved = {}) {
  const env = { ...process.env }
  if ('PATH' in saved) for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k]
  return { ...env, ...saved }
}

/**
 * Run a .vbs starter through Task Scheduler: a per-user task, once at 00:00 today, so it never fires by itself
 * (schtasks warns about the past time and still makes it); /Run starts it now, outside the caller's process tree.
 * If Task Scheduler refuses, wscript starts it directly.
 */
function runStarter(task, vbs) {
  const made = spawnSync('schtasks', ['/Create', '/F', '/TN', task, '/SC', 'ONCE', '/ST', '00:00', '/RL', 'LIMITED', '/TR', `wscript.exe "${vbs}"`], {
    stdio: 'ignore',
    windowsHide: true,
  })
  const ran = made.status === 0 && spawnSync('schtasks', ['/Run', '/TN', task], { stdio: 'ignore', windowsHide: true }).status === 0
  if (!ran) spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  return ran ? 'task' : 'wscript'
}

/** Is the supervisor for this label running? */
export function running(label) {
  return alive(readJson(pidFile(label))?.supervisor)
}

/** Save what to run, write the sign-in starter, and start it now (replacing one already running). */
export function install(label, command, args, { cwd = HOME, env = {} } = {}) {
  fs.mkdirSync(RUN, { recursive: true })
  fs.mkdirSync(LOGS, { recursive: true })
  fs.writeFileSync(specFile(label), JSON.stringify({ command, args, cwd, env }, null, 2) + '\n', { mode: 0o600 })
  fs.mkdirSync(startupDir(), { recursive: true })
  fs.writeFileSync(starterFile(label), starterText('run', label))
  stop(label)
  start(label)
}

/** Start the supervisor now (see runStarter). */
export function start(label) {
  if (running(label)) return true
  const starter = starterFile(label)
  if (!fs.existsSync(starter)) return false
  runStarter(taskName(label), starter)
  return true
}

/** Stop the supervisor and what it runs. It comes back at the next sign-in (or start()). */
export function stop(label) {
  const p = readJson(pidFile(label))
  if (p) {
    kill(p.supervisor)
    if (alive(p.child)) kill(p.child)
  }
  fs.rmSync(pidFile(label), { force: true })
}

/** Restart what it runs (new code): the supervisor starts it again straight away. */
export function restart(label) {
  const p = readJson(pidFile(label))
  if (!p || !alive(p.supervisor)) return start(label)
  fs.writeFileSync(path.join(RUN, `${label}.now`), '')
  kill(p.child)
  return true
}

export function remove(label) {
  stop(label)
  fs.rmSync(starterFile(label), { force: true })
  fs.rmSync(specFile(label), { force: true })
  spawnSync('schtasks', ['/Delete', '/F', '/TN', taskName(label)], { stdio: 'ignore', windowsHide: true })
}

/**
 * Run a command once, hidden, outside the caller's process tree (the Underboss page, started from a chat command
 * that ends straight after). Output goes to `log`. Returns how it was started ('task' or 'wscript').
 */
export function launch(name, command, args, { cwd = HOME, env = {}, log = logFile(name) } = {}) {
  fs.mkdirSync(RUN, { recursive: true })
  fs.mkdirSync(path.dirname(log), { recursive: true })
  fs.writeFileSync(path.join(RUN, `${name}.once.json`), JSON.stringify({ command, args, cwd, env, log }, null, 2) + '\n', { mode: 0o600 })
  const vbs = path.join(RUN, `${name}.vbs`)
  fs.writeFileSync(vbs, starterText('once', name))
  return runStarter(taskName(name), vbs)
}

/** `once`: run a launch() command and wait for it. */
async function once(name) {
  const spec = readJson(path.join(RUN, `${name}.once.json`))
  if (!spec) process.exit(1)
  const out = fs.openSync(spec.log, 'a')
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: mergeEnv(spec.env), stdio: ['ignore', out, out], windowsHide: true })
  child.on('error', (e) => fs.writeSync(out, `--- ${name} could not start: ${e.message}\n`))
  await new Promise((resolve) => child.on('close', resolve))
}

/**
 * Self-healing for a crash loop (Menawer, 2026-12-11: setup must fix itself, then report): if Underboss's code clone
 * (config.json `source`) is behind GitHub, pull it and run its NEW manager's update, outside this process tree (the
 * update stops this supervisor while it replaces the code, then starts it again). Returns what it did, for the report.
 */
function healByUpdating(label) {
  const config = readJson(path.join(HOME, 'config.json'))
  const source = config?.source
  if (label !== config?.label || !source || !fs.existsSync(path.join(source, '.git'))) return 'no code clone to update'
  const git = (...args) => spawnSync('git', ['-C', source, ...args], { encoding: 'utf8', timeout: 60_000, windowsHide: true })
  if (git('fetch', '-q', 'origin').status !== 0) return "couldn't reach GitHub"
  if (!(Number(git('rev-list', '--count', 'HEAD..FETCH_HEAD').stdout?.trim()) > 0)) return 'already the newest code'
  if (git('pull', '-q', '--ff-only').status !== 0 && git('reset', '-q', '--hard', 'FETCH_HEAD').status !== 0) return "couldn't take the newest code"
  const manager = path.join(source, 'plugin', 'scripts', 'voice.mjs')
  if (!fs.existsSync(manager)) return 'newest code has no manager'
  launch('underboss-heal', process.execPath, [manager, 'update', '--no-open'], { env: { VOICE_HOME: HOME, UB_HEALING: '1', UB_SELF_UPDATED: '1' } })
  return 'newer code found: updating'
}

/** The supervisor itself: one per label; restarts the command whenever it stops. */
async function supervise(label) {
  const spec = readJson(specFile(label))
  if (!spec) process.exit(1)
  const had = readJson(pidFile(label))
  if (had && had.supervisor !== process.pid && alive(had.supervisor)) process.exit(0) // already running
  fs.mkdirSync(LOGS, { recursive: true })
  const log = logFile(label)
  try {
    if (fs.statSync(log).size > LOG_MAX) fs.renameSync(log, `${log}.1`)
  } catch {}
  const save = (child) => fs.writeFileSync(pidFile(label), JSON.stringify({ supervisor: process.pid, child: child ?? null, since: Date.now() }))
  save(null)
  // A command that keeps stopping (3 times in 5 minutes, each within a minute of starting) is reported to
  // underbossai.com once an hour with its log's last lines (bin/report.mjs; 2026-12-11: the bridge crashed every
  // 10 s on Menawer's PC and nobody saw it until we looked over SSH).
  const quickStops = []
  let reportedAt = 0
  let healedAt = 0
  for (;;) {
    const startedAt = Date.now()
    const out = fs.openSync(log, 'a')
    fs.writeSync(out, `--- ${new Date().toISOString()} starting ${label}\n`)
    const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: mergeEnv(spec.env), stdio: ['ignore', out, out], windowsHide: true })
    save(child.pid)
    const code = await new Promise((resolve) => {
      child.on('exit', (c) => resolve(c))
      child.on('error', (e) => {
        fs.writeSync(out, `--- ${label} could not start: ${e.message}\n`)
        resolve(-1)
      })
    })
    fs.writeSync(out, `--- ${new Date().toISOString()} ${label} stopped (${code})\n`)
    fs.closeSync(out)
    if (code !== 0 && Date.now() - startedAt < 60_000) quickStops.push(Date.now())
    while (quickStops.length && quickStops[0] < Date.now() - 5 * 60_000) quickStops.shift()
    if (quickStops.length >= 3 && Date.now() - healedAt > 3_600_000) {
      // First try to fix it (a newer version may already have), then report what happened, once an hour each.
      healedAt = Date.now()
      let healed = ''
      try {
        healed = healByUpdating(label)
      } catch (e) {
        healed = `self-heal failed: ${e?.message ?? e}`
      }
      fs.appendFileSync(log, `--- ${new Date().toISOString()} ${label} keeps stopping; self-heal: ${healed}\n`)
      if (Date.now() - reportedAt > 3_600_000) {
        reportedAt = Date.now()
        import('./report.mjs')
          .then(({ sendReport, tail }) => sendReport({ step: label, message: `${label} keeps stopping on Windows: ${quickStops.length} times in 5 minutes (last exit code ${code}); self-heal: ${healed}`, detail: tail(log, 40) }))
          .catch(() => {})
      }
    }
    const now = path.join(RUN, `${label}.now`)
    const asked = fs.existsSync(now)
    fs.rmSync(now, { force: true })
    await new Promise((r) => setTimeout(r, asked ? 500 : RESTART_MS))
    // Removed meanwhile (uninstall): stop for good.
    if (!fs.existsSync(specFile(label))) process.exit(0)
    Object.assign(spec, readJson(specFile(label)) ?? {})
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const [cmd, label] = process.argv.slice(2)
  if (!label) {
    console.log('Usage: node bin/win-service.mjs run|once|status|stop|remove <label>')
    process.exit(1)
  }
  if (cmd === 'run') await supervise(label)
  else if (cmd === 'once') await once(label)
  else if (cmd === 'status') console.log(running(label) ? 'running' : 'not running')
  else if (cmd === 'stop') stop(label)
  else if (cmd === 'remove') remove(label)
  else process.exit(1)
}
