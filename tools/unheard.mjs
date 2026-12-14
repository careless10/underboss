#!/usr/bin/env node
// For the voice coordinator: the recent replies he didn't hear, i.e. never read aloud, or cut off in their first seconds
// ("read me the messages I didn't hear"). The bridge keeps the list (server/app/services/unheard.ts).
//
// Usage: node tools/unheard.mjs read [--hours N]    to read them out now: the newest 5 of the last hour, oldest first.
//                                                   Once he has heard the answer that reads them, they count as heard.
//        node tools/unheard.mjs count [--hours N]   only how many, when he just asks whether he missed anything
// Prints JSON: {"ok":true,"hours":1,"replies":[{from, minutesAgo, why, state, text}],"older":2,"aboutToBeRead":0}.
// `older`: more from the last day, before these. `aboutToBeRead`: Voice is on and will say them at his next pause.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from '../bin/port.mjs'

const out = (o, ok = true) => {
  process.stdout.write(JSON.stringify(o) + '\n')
  process.exit(ok ? 0 : 1)
}
const [action, flag, value] = process.argv.slice(2).map((a) => a.trim())
const hours = Number(value)
if ((action !== 'read' && action !== 'count') || (flag !== undefined && (flag !== '--hours' || !(hours > 0)))) out({ ok: false, error: 'Usage: unheard.mjs read|count [--hours N]' }, false)

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let token = ''
try {
  token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
} catch {
  out({ ok: false, error: "The bridge's local token is missing." }, false)
}
const query = new URLSearchParams({ ...(action === 'read' ? { read: '1' } : {}), ...(flag ? { hours: String(hours) } : {}) })
const res = await fetch(bridgeUrl(`/local/unheard?${query}`), { headers: { 'X-Local-Token': token } }).catch(() => null)
if (!res) out({ ok: false, error: "The bridge isn't running." }, false)
const reply = await res.json().catch(() => ({}))
if (!res.ok) out({ ok: false, error: reply.error ?? `Refused (${res.status})` }, false)
out(action === 'count' ? { ok: true, hours: reply.hours, count: reply.replies.length, older: reply.older, aboutToBeRead: reply.aboutToBeRead } : reply)
