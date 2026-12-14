#!/usr/bin/env node
// The tunnel of a plugin install: the service that makes this computer reachable from the phone (bin/join.mjs sets it up).
// Until 2026-12-14 nothing looked after it: on a tester's PC it stopped in the morning, an update in the evening said
// "Underboss is running", and the phone couldn't reach the computer. Now an update brings it up and checks the public
// address (plugin/scripts/voice.mjs), and the bridge looks every few minutes (server/app/services/address_watch.ts).
//
//   node bin/tunnel.mjs up         start it if it isn't running
//   node bin/tunnel.mjs restart    start it afresh
// Prints one JSON line. Does nothing on a bridge that isn't a plugin install (no config.json naming it above).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const BRIDGE = path.resolve(import.meta.dirname, '..')
const HOME = path.dirname(BRIDGE)

function label() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'))
    return path.resolve(String(c.bridge ?? '')) === BRIDGE ? (c.tunnelLabel ?? 'app.voice.tunnel') : null
  } catch {
    return null
  }
}

/** 'started' | 'restarted' | 'running' (nothing to do) | 'none' (no tunnel here) | 'failed' */
export async function tunnel(what) {
  const name = label()
  if (!name) return 'none'
  const again = what === 'restart'
  if (process.platform === 'win32') {
    if (!fs.existsSync(path.join(HOME, 'run', `${name}.service.json`))) return 'none'
    process.env.VOICE_HOME = HOME // win-service.mjs reads it when it loads
    const svc = await import('./win-service.mjs')
    const up = svc.running(name)
    // One of an older version keeps running its old code until it's started afresh.
    if (up && !again && svc.current(name)) return 'running'
    if (!(up ? svc.startAfresh(name) : svc.start(name))) return 'failed'
    for (let i = 0; i < 60; i++) {
      if (svc.current(name)) return up ? 'restarted' : 'started'
      await new Promise((r) => setTimeout(r, 500))
    }
    return 'failed'
  }
  if (process.platform !== 'darwin') return 'none'
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${name}.plist`)
  if (!fs.existsSync(plist)) return 'none'
  const ctl = (...args) => spawnSync('launchctl', args, { stdio: 'ignore' }).status === 0
  const domain = `gui/${process.getuid()}`
  if (!ctl('print', `${domain}/${name}`)) return ctl('bootstrap', domain, plist) ? 'started' : 'failed'
  if (!again) return 'running'
  return ctl('kickstart', '-k', `${domain}/${name}`) ? 'restarted' : 'failed'
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const result = await tunnel(process.argv[2] === 'restart' ? 'restart' : 'up').catch((e) => `failed: ${String(e?.message ?? e).slice(0, 200)}`)
  console.log(JSON.stringify({ tunnel: result }))
}
