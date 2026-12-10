#!/usr/bin/env node
// Per-call timeline of Live mode, from the bridge log.
//
//   node tools/live-log.mjs            last 5 calls
//   node tools/live-log.mjs 20         last 20 calls
//
// Each call shows how long it lasted and WHO ended it:
//   phone:user_tap           you tapped hang up
//   phone:screen_hidden_60s  the screen was off / Safari in background for 60 s
//   phone:page_closed        Safari closed or reloaded the page
//   watchdog idle / max_duration   the bridge's timers (quiet minutes / 30-min cap)
//   openai …                  OpenAI ended it (expired, connection_lost, …)
// plus phone events (screen hidden/visible, wake lock taken/released, WebRTC state).
import fs from 'node:fs'
import os from 'node:os'

const file = process.env.VOICE_BRIDGE_LOG || `${os.homedir()}/Library/Logs/local.voice-bridge.log`
const want = Number(process.argv[2] || 5)
const lines = fs.readFileSync(file, 'utf8').split('\n')

const calls = new Map()
const loose = []
for (const line of lines) {
  if (!line.includes('"live: ')) continue
  let o
  try {
    o = JSON.parse(line)
  } catch {
    continue
  }
  const id = o.id ?? null
  const entry = { t: o.time, msg: o.msg.replace(/^live: /, ''), o }
  if (!id) {
    loose.push(entry)
    continue
  }
  if (!calls.has(id)) calls.set(id, [])
  calls.get(id).push(entry)
}

const hhmmss = (t) => new Date(t).toLocaleTimeString([], { hour12: false })
const brief = (o) => {
  const pick = { ...o }
  for (const k of ['level', 'time', 'pid', 'hostname', 'msg', 'id']) delete pick[k]
  if (pick.detail) {
    const { t, ...d } = pick.detail
    pick.detail = d
  }
  const s = JSON.stringify(pick)
  return s === '{}' ? '' : s.replace(/"/g, '').slice(0, 220)
}

for (const [id, events] of [...calls].slice(-want)) {
  const start = events[0].t
  const closed = events.find((e) => e.msg === 'session closed')
  const closing = events.find((e) => e.msg === 'closing session')
  const who = closing?.o.source ?? closed?.o.source ?? (closed ? 'openai' : 'still open?')
  const why = closed?.o.reason ?? closing?.o.reason ?? ''
  const secs = closed?.o.usage?.seconds ?? Math.round(((closed?.t ?? Date.now()) - start) / 1000)
  console.log(`\n■ ${hhmmss(start)}  call …${id.slice(-6)}  ${Math.floor(secs / 60)}m${secs % 60}s  ended by: ${who}${why ? ` (${why})` : ''}`)
  for (const e of events) console.log(`   ${hhmmss(e.t)}  +${Math.round((e.t - start) / 1000)}s  ${e.msg}  ${brief(e.o)}`)
}
if (loose.length) {
  console.log('\nEvents without a call id (last 5):')
  for (const e of loose.slice(-5)) console.log(`   ${hhmmss(e.t)}  ${e.msg}  ${brief(e.o)}`)
}
