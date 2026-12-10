#!/usr/bin/env node
// Text-mode client for the bridge: logs in, follows /api/events, sends typed commands.
//
//   BRIDGE_URL=http://127.0.0.1:3333 BRIDGE_PASS=... node tools/smoke.mjs "Which agents are running?" ["next command" ...]
//
// Each command waits for its answer before sending the next. After the last one it keeps
// listening for --linger seconds (default 60) so late updates from sessions are printed.
import { randomUUID } from 'node:crypto'

const base = process.env.BRIDGE_URL || 'http://127.0.0.1:3333'
const pass = process.env.BRIDGE_PASS
const args = process.argv.slice(2)
const lingerIdx = args.indexOf('--linger')
const linger = lingerIdx >= 0 ? Number(args.splice(lingerIdx, 2)[1]) : 60
const commands = args
if (!pass) throw new Error('Set BRIDGE_PASS')

const t0 = Date.now()
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`
const H = { 'Content-Type': 'application/json', 'X-Voice-Bridge': '1' }

const login = await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ passphrase: pass }) })
if (!login.ok) throw new Error(`login ${login.status} ${await login.text()}`)
const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
console.log(ts(), 'logged in')

const waiters = new Map()
const es = await fetch(`${base}/api/events`, { headers: { cookie } })
;(async () => {
  const dec = new TextDecoder()
  let buf = ''
  for await (const chunk of es.body) {
    buf += dec.decode(chunk, { stream: true })
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, i)
      buf = buf.slice(i + 2)
      const data = frame.split('\n').find((l) => l.startsWith('data: '))
      if (!data) continue
      const e = JSON.parse(data.slice(6))
      if (e.type === 'turn.completed') {
        console.log(ts(), `◀ [${e.origin}] state=${e.state} target=${e.target ?? '-'} :: ${e.text}`)
        waiters.get(e.id)?.(e)
      } else if (e.type === 'turn.failed') {
        console.log(ts(), `✖ turn failed: ${e.error}`)
        waiters.get(e.id)?.(e)
      } else if (e.epoch) {
        console.log(ts(), `hello coordinator=${e.coordinator?.status}`)
      } else {
        const { seq, at, ...rest } = e
        console.log(ts(), '·', JSON.stringify(rest))
      }
    }
  }
})()

const post = (body) =>
  fetch(`${base}/api/turns`, { method: 'POST', headers: { ...H, cookie }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }))

for (const text of commands) {
  const id = randomUUID()
  const done = new Promise((r) => waiters.set(id, r))
  console.log(ts(), `▶ ${text}`)
  const r = await post({ id, text })
  console.log(ts(), `  POST ${r.status} duplicate=${r.body.duplicate}`)
  if (process.env.RETRY_TEST) {
    const again = await post({ id, text })
    console.log(ts(), `  retry same id → ${again.status} duplicate=${again.body.duplicate}`)
  }
  await Promise.race([done, new Promise((r) => setTimeout(() => { console.log(ts(), "  (no answer within 90s)"); r() }, 90000))])
}
console.log(ts(), `listening ${linger}s for late updates…`)
setTimeout(() => process.exit(0), linger * 1000)
