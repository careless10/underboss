#!/usr/bin/env node
// Read-only: list Claude Code sessions, running AND closed, so the voice coordinator can find a
// session by a loosely spoken name ("vaig" → vague-help-request) even when it isn't running.
//
// Usage: node tools/sessions.mjs [search words] [--limit 40]
//
// Uses the official `claude agents --json --all` listing (background sessions, including closed
// and completed ones). With search words, sessions are ranked by how well their name matches;
// without, the most recently started come first. Never writes anything.
// On other people's computers also the chats of the Claude app that aren't running (desktop-chats.mjs).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { nameKey, pointer } from './chat-names.mjs'
import { closedChats, readWoken } from './desktop-chats.mjs'

const args = process.argv.slice(2)
const li = args.indexOf('--limit')
const limit = li >= 0 ? Math.max(1, Math.min(100, Number(args[li + 1]) || 40)) : 40
const words = args.filter((a, i) => !a.startsWith('--') && !(li >= 0 && i === li + 1))
const query = words.join(' ').toLowerCase().trim()

const out = (obj) => {
  process.stdout.write(JSON.stringify(obj, null, 1) + '\n')
  process.exit(0)
}

let agents = []
try {
  const claude = process.env.CLAUDE_BIN || 'claude'
  agents = JSON.parse(execFileSync(claude, ['agents', '--json', '--all'], { encoding: 'utf8', timeout: 30000 }))
} catch (e) {
  out({ ok: false, error: `claude agents --json failed: ${e.message}` })
}

const coordinator = process.env.COORDINATOR_NAME || 'voice-coordinator'
const ago = (ms) => {
  if (!ms) return null
  const m = Math.round((Date.now() - ms) / 60000)
  return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`
}

// Loose match: whole name, each word, then a fuzzy prefix/letters test ("vaig" ~ "vague").
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, ' ').trim()
function score(name) {
  if (!query) return 0
  const n = norm(name)
  const q = norm(query)
  if (n === q) return 100
  if (n.includes(q)) return 80
  let s = 0
  for (const w of q.split(' ')) {
    if (!w) continue
    if (n.split(' ').some((p) => p.startsWith(w) || w.startsWith(p))) s += 30
    else if (n.split(' ').some((p) => p.length > 2 && p.slice(0, 2) === w.slice(0, 2))) s += 12
  }
  return s
}

// Sessions he hid in the Voice app (storage/hidden-sessions.json): listed, flagged, off limits.
let hidden = []
try {
  hidden = JSON.parse(fs.readFileSync(process.env.HIDDEN_FILE || path.join(import.meta.dirname, '..', 'storage', 'hidden-sessions.json'), 'utf8'))
} catch {}
// Claude Code says "busy" while a background command or task runs, even with the session at its prompt. Its transcript
// tells the two apart: its last turn ended and nothing was written for 4 s = "background" (not working: free to
// message or compact). Same rule as the bridge's services/sessions.ts restState/activityOf.
const PROJECTS = path.join(process.env.HOME || '', '.claude', 'projects')
let projectDirs = null
function turnEnded(sessionId) {
  try {
    projectDirs ??= fs.readdirSync(PROJECTS)
    for (const d of projectDirs) {
      const file = path.join(PROJECTS, d, `${sessionId}.jsonl`)
      if (!fs.existsSync(file)) continue
      const st = fs.statSync(file)
      const len = Math.min(st.size, 512 * 1024)
      const buf = Buffer.alloc(len)
      const fd = fs.openSync(file, 'r')
      fs.readSync(fd, buf, 0, len, st.size - len)
      fs.closeSync(fd)
      let last = null
      let endedAt = 0
      for (const line of buf.toString('utf8').split('\n')) {
        let r
        try {
          r = JSON.parse(line)
        } catch {
          continue
        }
        if (!r || !['user', 'assistant', 'system'].includes(r.type)) continue
        const end = r.type === 'system' && (r.subtype === 'turn_duration' || r.subtype === 'compact_boundary')
        if (end) endedAt = Math.max(endedAt, Date.parse(r.timestamp ?? '') || 0)
        if (r.type === 'system' && !end) continue
        last = r
      }
      const c = last?.message?.content
      const ended = (last?.type === 'system') || (last?.type === 'user' && typeof c === 'string' && /<local-command-stdout>|<local-command-caveat>/.test(c))
      return ended && Date.now() - st.mtimeMs > 4000 ? endedAt || st.mtimeMs : null
    }
  } catch {}
  return null
}
function activity(a) {
  if (!a.pid) return null
  if (a.status === 'idle' || a.status === 'waiting') return a.status
  if (a.status !== 'busy') return null
  return a.sessionId && turnEnded(String(a.sessionId)) ? 'background' : 'working'
}

// Running chats that share a name: each keeps its row, with the address only it has (tools/send-guard.mjs reads it; a
// bridge from before that hook doesn't set CHAT_ADDRESSES).
const running = agents.filter((a) => a.pid && a.name && a.sessionId && a.name !== coordinator).map((a) => nameKey(a.name))
const isTwin = (a) => Boolean(process.env.CHAT_ADDRESSES && a.pid && a.sessionId) && running.filter((k) => k === nameKey(a.name)).length > 1

const rows = agents
  .filter((a) => a.name && a.name !== coordinator)
  .map((a) => ({
    name: String(a.name),
    running: Boolean(a.pid),
    status: a.status ?? (a.pid ? null : 'closed'),
    ...(a.pid ? { activity: activity(a) } : {}),
    state: a.state ?? null,
    project: a.cwd ? String(a.cwd).split(/[\\/]/).filter(Boolean).pop() : null,
    started: ago(a.startedAt),
    startedAt: a.startedAt ?? 0,
    match: score(String(a.name)),
    ...(hidden.includes(String(a.name)) ? { hidden: true } : {}),
    ...(isTwin(a) ? { to: pointer({ name: String(a.name), sessionId: a.sessionId }) } : {}),
  }))

// The Claude app's chats stop when the app is closed, and Claude's own list drops them. Menawer's own wake script doesn't
// know them, so only where revive.mjs is used.
if (process.env.VOICE_USER_NAME) {
  const { copies, known } = readWoken()
  for (const c of closedChats({ running: agents.filter((a) => a.sessionId).map((a) => a.sessionId), ignore: copies, known }))
    if (c.name !== coordinator)
      rows.push({
        name: c.name,
        running: false,
        status: 'closed',
        state: null,
        app: 'Claude app',
        project: c.folder ? c.folder.split(/[\\/]/).filter(Boolean).pop() : null,
        started: ago(c.lastUsed),
        startedAt: c.lastUsed,
        match: score(c.name),
        ...(hidden.includes(c.name) ? { hidden: true } : {}),
      })
}

// One row per name: prefer the running one, then the newest.
const byName = new Map()
for (const r of rows) {
  if (r.to) {
    byName.set(r.to, r)
    continue
  }
  if (!r.running && rows.some((x) => x.to && x.name === r.name)) continue
  const prev = byName.get(r.name)
  if (!prev || (r.running && !prev.running) || (r.running === prev.running && r.startedAt > prev.startedAt)) byName.set(r.name, r)
}
let list = [...byName.values()]
if (query) list = list.filter((r) => r.match > 0).sort((a, b) => b.match - a.match || Number(b.running) - Number(a.running))
else list.sort((a, b) => Number(b.running) - Number(a.running) || b.startedAt - a.startedAt)

out({
  ok: true,
  query: query || null,
  total: byName.size,
  sessions: list.slice(0, limit).map(({ startedAt, match, ...r }) => (query ? { ...r, match } : r)),
  hint: 'activity: working = in a turn right now; background = its turn ended and it sits at its prompt with a background command or task running (status says busy, but it is not working: free to message or compact); idle; waiting = a prompt waits at the Mac. Closed sessions can be read with last-reply.mjs or reopened with the revive script. app: a chat made in the Claude app (started = last used); wake it the same way. to: several running sessions have this name; the address only this one has, for SendMessage and last-reply.mjs, exactly as written. hidden: true means he hid it in the Voice app: never message or revive it.',
})
