#!/usr/bin/env node
// Underboss's background services on Windows (2026-12-11; Menawer by voice: "make Underboss setup work on Windows
// too"), the counterpart of the Mac's LaunchAgents, with no admin password:
//   - a hidden starter in the user's Startup folder (`Underboss <label>.vbs`) runs this file at sign-in as a small
//     supervisor: it starts the command, restarts it 10 s after it stops (launchd's KeepAlive + ThrottleInterval),
//     and keeps its own pid and the child's in VOICE_HOME/run/<label>.json. While it lives it holds a named pipe of its
//     own: that is how anyone knows it's running. A saved pid alone isn't proof: after the computer restarts, another
//     program can have that number, and the service then never started again (found 2026-12-14);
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
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const MAIN = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === SELF
const USUAL_HOME = path.join(os.homedir(), '.voice')
// The starter names the folder when it isn't the usual one (a starter gets no environment of ours).
const HOME = (MAIN && process.argv[4]) || process.env.VOICE_HOME || USUAL_HOME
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
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const PIPES = '\\\\.\\pipe\\'
const pipeName = (label) => `underboss-${label}-${createHash('sha1').update(path.resolve(HOME).toLowerCase()).digest('hex').slice(0, 10)}`
/** Where the supervisor listens (anywhere but Windows: only for trying this file out). */
const pipePath = (label) => (process.platform === 'win32' ? PIPES + pipeName(label) : path.join(os.tmpdir(), `${pipeName(label)}.sock`))
function pipeOpen(label) {
  if (process.platform !== 'win32') return fs.existsSync(pipePath(label))
  try {
    return fs.readdirSync(PIPES).includes(pipeName(label)) // looks at the names only, connects to nothing
  } catch {
    return null // can't tell
  }
}
/** The command line of a running process, or '' (gone, or can't tell). */
function commandOf(pid) {
  try {
    if (process.platform !== 'win32') return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim()
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}
/** Is this process what we started for `label` (its last argument: the token file, the bridge's start script)? */
function ourChild(label, pid) {
  const last = readJson(specFile(label))?.args?.at(-1)
  return Boolean(pid && last && alive(pid) && commandOf(pid).includes(last))
}
const vbsQuote = (s) => `"${s.replaceAll('"', '""')}"`
/** A .vbs that runs `node win-service.mjs <mode> <name>` with no window (0 = hidden; False = don't wait). */
const starterText = (mode, name) => {
  const elsewhere = path.resolve(HOME) === path.resolve(USUAL_HOME) ? '' : ` ${vbsQuote(HOME)}`
  return `CreateObject("WScript.Shell").Run ${vbsQuote(`${vbsQuote(process.execPath)} ${vbsQuote(SELF)} ${mode} ${name}${elsewhere}`)}, 0, False\r\n`
}

/** The environment for a child: this one plus the saved one, with one PATH key (Windows keeps it as "Path"). */
function mergeEnv(saved = {}) {
  const env = { ...process.env }
  if ('PATH' in saved) for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k]
  return { ...env, ...saved }
}

/**
 * Run a .vbs starter through Task Scheduler: a per-user task, once at 00:00 today, so it never fires by itself
 * (schtasks warns about the past time and still makes it); /Run starts it now, outside the caller's process tree.
 * If Task Scheduler refuses, wscript starts it directly. It can also take the order and start nothing: by default a task
 * doesn't start on battery power (learn.microsoft.com, TaskSettings.DisallowStartIfOnBatteries), and then a laptop's
 * Underboss stayed off without a word. So `began` looks whether it's really there, for up to 10 s. A task that comes
 * later anyway finds the place taken.
 */
function runStarter(task, vbs, began) {
  const made = spawnSync('schtasks', ['/Create', '/F', '/TN', task, '/SC', 'ONCE', '/ST', '00:00', '/RL', 'LIMITED', '/TR', `wscript.exe "${vbs}"`], {
    stdio: 'ignore',
    windowsHide: true,
  })
  let ran = made.status === 0 && spawnSync('schtasks', ['/Run', '/TN', task], { stdio: 'ignore', windowsHide: true }).status === 0
  if (ran) {
    for (let i = 0; i < 40 && !began(); i++) nap(250)
    ran = began()
  }
  if (!ran) spawn('wscript.exe', [vbs], { cwd: HOME, detached: true, stdio: 'ignore', windowsHide: true }).unref()
  return ran ? 'task' : 'wscript'
}

const isSupervisor = (label, command) => command.includes('win-service') && command.includes(label)
/** true, false, or null: a process has the saved number and we can't tell whose it is. */
function look(label) {
  const p = readJson(pidFile(label))
  const open = pipeOpen(label)
  if (open) return true
  if (!p || !alive(p.supervisor)) return false
  if (p.pipe && open === false) return false // its pipe is gone, so is it: the number is another program's now
  // Started by a version before the pipe (until its first update): look at what that process is.
  const command = commandOf(p.supervisor)
  return command ? isSupervisor(label, command) : null
}
/** Is the supervisor for this label running? */
export const running = (label) => look(label) !== false
/** Was it started by this version of the file (older ones know no pipe)? */
export const current = (label) => pipeOpen(label) === true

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
  try {
    fs.writeFileSync(starter, starterText('run', label)) // one made by an older version, or before something moved
  } catch {}
  runStarter(taskName(label), starter, () => pipeOpen(label) !== false)
  return true
}

/** Stop the supervisor and what it runs. It comes back at the next sign-in (or start()). */
export function stop(label) {
  const p = readJson(pidFile(label))
  if (p) {
    // Only ever what is ours: the saved numbers can be other programs' by now.
    if (look(label)) kill(p.supervisor)
    if (ourChild(label, p.child)) kill(p.child)
    for (let i = 0; i < 50 && pipeOpen(label); i++) nap(100) // or start() would think it still runs
  }
  fs.rmSync(pidFile(label), { force: true })
}

/** Restart what it runs (new code): the supervisor starts it again straight away. */
export function restart(label) {
  const p = readJson(pidFile(label))
  if (!p || !running(label)) return start(label)
  fs.writeFileSync(path.join(RUN, `${label}.now`), '')
  if (p.child) kill(p.child)
  return true
}

/** Stop it and start it again, supervisor too. */
export function startAfresh(label) {
  stop(label)
  return start(label)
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
  const began = path.join(RUN, `${name}.began`)
  fs.rmSync(began, { force: true })
  return runStarter(taskName(name), vbs, () => fs.existsSync(began))
}

/** `once`: run a launch() command and wait for it. */
async function once(name) {
  const spec = readJson(path.join(RUN, `${name}.once.json`))
  if (!spec) process.exit(1)
  fs.writeFileSync(path.join(RUN, `${name}.began`), String(Date.now()))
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
  // One per label: whoever holds the pipe. It closes by itself when this process ends, however it ends.
  const door = net.createServer((s) => s.destroy())
  const held = await new Promise((resolve) => {
    door.on('error', (e) => resolve(e.code === 'EADDRINUSE' ? 'another' : 'none'))
    door.listen(pipePath(label), () => resolve('us'))
  })
  if (held === 'another') process.exit(0) // already running
  if (process.platform !== 'win32') process.on('exit', () => fs.rmSync(pipePath(label), { force: true }))
  const had = readJson(pidFile(label))
  if (had && had.supervisor !== process.pid && !had.pipe && alive(had.supervisor)) {
    if (isSupervisor(label, commandOf(had.supervisor))) process.exit(0) // one of an older version is running
  }
  // Its supervisor was ended without it: two at once would fight over the port or the address.
  if (ourChild(label, had?.child)) kill(had.child)
  fs.mkdirSync(LOGS, { recursive: true })
  const log = logFile(label)
  try {
    if (fs.statSync(log).size > LOG_MAX) fs.renameSync(log, `${log}.1`)
  } catch {}
  const save = (child) => fs.writeFileSync(pidFile(label), JSON.stringify({ supervisor: process.pid, child: child ?? null, since: Date.now(), ...(held === 'us' ? { pipe: pipeName(label) } : {}) }))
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
    save(null)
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

if (MAIN) {
  const [cmd, label] = process.argv.slice(2)
  if (!label) {
    console.log('Usage: node bin/win-service.mjs run|once|status|stop|remove <label>')
    process.exit(1)
  }
  // Never in the folder it was started from: Windows can't move a folder someone works in, and a keeper started by the
  // bridge held bridge\server for good, so no update could replace the code (seen on a PC, 2026-12-14).
  if (cmd === 'run' || cmd === 'once') process.chdir(HOME)
  if (cmd === 'run') await supervise(label)
  else if (cmd === 'once') await once(label)
  else if (cmd === 'status') console.log(running(label) ? 'running' : 'not running')
  else if (cmd === 'stop') stop(label)
  else if (cmd === 'remove') remove(label)
  else process.exit(1)
}
