#!/usr/bin/env node
// Make this copy's coordinator instructions its own: coordinator/VOICE_COORDINATOR.md names the
// folder it was written in (for the phone-browser script) and the coordinator's name, which other
// sessions use to answer it. A copy installed elsewhere (the Voice plugin's ~/.voice/bridge) must
// point at its own scripts, and one with its own COORDINATOR_NAME (server/.env) must answer to it,
// or a session's reply would reach another Voice on the same Mac. Safe to run again.
//
//   node bin/localize.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = process.env.VB_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WRITTEN_IN = '/Users/menawer/Projects/voice-bridge/' // where the instructions were written

let name = 'voice-coordinator'
try {
  const line = fs.readFileSync(path.join(root, 'server', '.env'), 'utf8').split('\n').find((l) => l.startsWith('COORDINATOR_NAME='))
  name = line?.slice('COORDINATOR_NAME='.length).trim() || name
} catch {}

const file = path.join(root, 'coordinator', 'VOICE_COORDINATOR.md')
const before = fs.readFileSync(file, 'utf8')
let text = path.resolve(root) + '/' === WRITTEN_IN ? before : before.replaceAll(WRITTEN_IN, path.resolve(root) + '/')
if (name !== 'voice-coordinator') text = text.replace(/voice-coordinator(?![-\w])/g, name)
if (text !== before) fs.writeFileSync(file, text)
console.log(`✓ coordinator instructions point at ${root} and answer to ${name}`)
