#!/usr/bin/env node
// Start Underboss's automatic update in the background (Menawer by voice, 2026-12-12: the plugin and the bridge keep
// themselves up to date, nothing for the person to do). The running bridge calls this twice a day
// (server/start/auto_update.ts) and a new Claude chat when the last look is old (voice.mjs ensure). The work is
// `voice.mjs auto-update` in the code clone; it runs outside the caller's process tree, because an update stops the
// bridge that asked for it. Only for a plugin install (config.json next to this bridge): nothing happens on a bridge
// set up by hand.
//   node bin/auto-update.mjs [--now] [--asked]     --now: looks even if it looked a moment ago. --asked: the person asked for
//                                                  it (services/asked_update.ts), so also while Underboss is in use
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = path.resolve(root, '..')
let config = null
try {
  config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
} catch {}
const manager = config?.source ? path.join(config.source, 'plugin', 'scripts', 'voice.mjs') : ''
if (!config || path.resolve(config.bridge ?? '') !== root || !fs.existsSync(manager)) process.exit(0)

const args = [manager, 'auto-update', ...['--now', '--asked'].filter((f) => process.argv.includes(f))]
const env = { VOICE_HOME: home }
const node = config.node && fs.existsSync(config.node) ? config.node : process.execPath
if (process.platform === 'win32') {
  // Task Scheduler runs it, so stopping the bridge (taskkill /T) can't take it along.
  process.env.VOICE_HOME = home
  const { launch } = await import('./win-service.mjs')
  launch('underboss-update', node, args, { cwd: home, env })
} else {
  fs.mkdirSync(path.join(home, 'logs'), { recursive: true })
  const log = fs.openSync(path.join(home, 'logs', 'auto-update.log'), 'a')
  spawn(node, args, { cwd: home, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', log, log] }).unref()
}
