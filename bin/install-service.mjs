#!/usr/bin/env node
// Keep the bridge running in the background, starting at login.
//   macOS:   a LaunchAgent (bin/install-launchd.sh), restarted if it stops
//   Windows: a hidden starter in the Startup folder (no admin needed), started now too
//   node bin/install-service.mjs --remove   undoes it
// VOICE_LABEL names the service (the Voice plugin uses app.voice.bridge; unset = local.voice-bridge).
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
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
  // A .vbs starter runs node without a console window. A small loop restarts the bridge if it
  // stops, like launchd's KeepAlive.
  const startup = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
  const vbs = path.join(startup, 'Voice Bridge.vbs')
  const loop = path.join(root, 'storage', 'run-bridge.cmd')
  if (remove) {
    fs.rmSync(vbs, { force: true })
    fs.rmSync(loop, { force: true })
    console.log('✓ removed (stop the running one in Task Manager: node.exe)')
  } else {
    fs.mkdirSync(path.dirname(loop), { recursive: true })
    const log = path.join(root, 'storage', 'bridge.log')
    fs.writeFileSync(loop, `@echo off\r\n:loop\r\n"${process.execPath}" "${path.join(root, 'bin', 'start.mjs')}" >> "${log}" 2>&1\r\ntimeout /t 10 /nobreak >nul\r\ngoto loop\r\n`)
    fs.writeFileSync(vbs, `CreateObject("WScript.Shell").Run """${loop}""", 0, False\r\n`)
    spawn('wscript', [vbs], { detached: true, stdio: 'ignore' }).unref()
    console.log(`✓ Voice Bridge starts at login and is starting now (log: ${log})`)
  }
} else {
  console.error('Only macOS and Windows are supported for now.')
  process.exit(1)
}
