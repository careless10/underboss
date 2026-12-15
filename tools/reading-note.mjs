#!/usr/bin/env node
// The helper's UserPromptSubmit hook (server/app/services/coordinator.ts): adds to every message it gets, also those from
// other sessions, the replies Voice hasn't read aloud yet (server/app/services/reading.ts), so it can say which ones its
// reply settles. Never in the way: no bridge, no token or a slow answer = no note, within 1.5 s.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
try {
  const token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
  const res = await fetch(bridgeUrl('/local/reading-note'), { headers: { 'X-Local-Token': token }, signal: AbortSignal.timeout(1500) })
  const note = res.ok ? (await res.json()).note : ''
  if (note) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note } }))
} catch {}
process.exit(0)
