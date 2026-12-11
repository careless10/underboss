#!/usr/bin/env node
// Keep the bridge running in the background, starting at login.
//   macOS:   a LaunchAgent (bin/install-launchd.sh), restarted if it stops
//   Windows: a supervisor started at sign-in from the Startup folder (bin/win-service.mjs, no admin), started now too
//   node bin/install-service.mjs --remove   undoes it
// VOICE_LABEL names the service (the Voice plugin uses app.voice.bridge; unset = local.voice-bridge).
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const remove = process.argv.includes('--remove')

if (process.platform === 'darwin') {
  if (remove) {
    execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${process.env.VOICE_LABEL || 'local.voice-bridge'}`], { stdio: 'ignore' })
    console.log('✓ removed')
  } else {
    execFileSync('/bin/sh', [path.join(root, 'bin', 'install-launchd.sh')], { stdio: 'inherit' })
  }
} else if (process.platform === 'win32') {
  // A supervisor started at sign-in from the Startup folder, restarting the bridge if it stops, like launchd's
  // KeepAlive (bin/win-service.mjs; no admin). Logs in VOICE_HOME/logs (default ~/.voice/logs).
  const svc = await import('./win-service.mjs')
  const label = process.env.VOICE_LABEL || 'local.voice-bridge'
  if (remove) {
    svc.remove(label)
    console.log('✓ removed')
  } else {
    // The bridge finds node (its tools) and claude (the coordinator) on this PATH.
    const dirs = [path.dirname(process.execPath), process.env.VOICE_CLAUDE ? path.dirname(process.env.VOICE_CLAUDE) : '']
    const PATH = [...dirs.filter(Boolean), process.env.PATH ?? ''].join(path.delimiter)
    const keep = ['VOICE_HOME', 'VB_ROOT', 'VOICE_LABEL', 'VOICE_TUNNEL_LABEL', 'VOICE_CLAUDE', 'VOICE_CLOUDFLARED']
    const env = { PATH, ...Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]])) }
    svc.install(label, process.execPath, [path.join(root, 'bin', 'start.mjs')], { cwd: root, env })
    console.log(`✓ Underboss starts at sign-in and is starting now (log: ${svc.logFile(label)})`)
  }
} else {
  console.error('Only macOS and Windows are supported for now.')
  process.exit(1)
}
