#!/usr/bin/env node
// Make this copy's coordinator instructions its own: coordinator/VOICE_COORDINATOR.md names the
// folder it was written in (for the phone-browser script) and the coordinator's name, which other
// sessions use to answer it. A copy installed elsewhere (the Voice plugin's ~/.voice/bridge) must
// point at its own scripts, and one with its own COORDINATOR_NAME (server/.env) must answer to it,
// or a session's reply would reach another Voice on the same Mac. Safe to run again.
//
//   node bin/localize.mjs
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const root = process.env.VB_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WRITTEN_IN = '/Users/menawer/Projects/voice-bridge/' // where the instructions were written

let name = 'voice-coordinator'
try {
  const line = fs.readFileSync(path.join(root, 'server', '.env'), 'utf8').split('\n').find((l) => l.startsWith('COORDINATOR_NAME='))
  name = line?.slice('COORDINATOR_NAME='.length).trim() || name
} catch {}

// With forward slashes on Windows (C:/Users/…/): the coordinator runs these paths in Git Bash, which drops backslashes.
const here = path.resolve(root).split(path.sep).join('/') + '/'
const file = path.join(root, 'coordinator', 'VOICE_COORDINATOR.md')
const before = fs.readFileSync(file, 'utf8')
let text = here === WRITTEN_IN ? before : before.replaceAll(WRITTEN_IN, here)
if (name !== 'voice-coordinator') text = text.replace(/voice-coordinator(?![-\w])/g, name)
if (text !== before) fs.writeFileSync(file, text)
console.log(`✓ coordinator instructions point at ${root} and answer to ${name}`)

// Whose bridge (2026-12-11): the prompts were written for Menawer and say his name. A copy installed elsewhere
// says its own person's first name instead (VOICE_USER_NAME in server/.env, server/app/services/user_name.ts).
// bin/join.mjs gives setup.mjs the name from the Underboss invite; with none, this computer's own user name.
// "-" means none is known: the prompts then say "the user". His own folder never gets one.
if (here !== WRITTEN_IN) {
  const envFile = path.join(root, 'server', '.env')
  try {
    const env = fs.readFileSync(envFile, 'utf8')
    if (!/^VOICE_USER_NAME=/m.test(env)) {
      let full = ''
      try {
        if (process.platform === 'darwin') full = execFileSync('id', ['-F'], { encoding: 'utf8' }).trim()
        // Windows: the account's full name (a Microsoft account's own name); a Windows user name like "gaming" is
        // often not a name, so with none the prompts say "the user".
        else if (process.platform === 'win32')
          full = execFileSync('powershell.exe', ['-NoProfile', '-Command', '([adsi]"WinNT://$env:COMPUTERNAME/$env:USERNAME,user").FullName'], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim()
      } catch {}
      if (!full && process.platform !== 'win32') {
        try {
          full = os.userInfo().username
        } catch {}
      }
      const first = full.normalize('NFC').trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, '').slice(0, 30)
      fs.writeFileSync(envFile, env.replace(/\n*$/, '\n') + `VOICE_USER_NAME=${/\p{L}/u.test(first) ? first : '-'}\n`, { mode: 0o600 })
      fs.chmodSync(envFile, 0o600)
      console.log("✓ the voice calls this computer's person by their own name (VOICE_USER_NAME)")
    }
  } catch {}
}
