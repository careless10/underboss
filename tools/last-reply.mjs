#!/usr/bin/env node
// Read-only: print the most recent assistant reply of a Claude Code session.
//
// Usage: node tools/last-reply.mjs <session-name-or-id> [--chars 3000] [--count 1]
//
// The voice coordinator calls this for "read me its last response" so that it does not
// have to interrupt a busy session with a message. It resolves the name with the official
// `claude agents --json --all` listing, then reads that session's transcript file
// (~/.claude/projects/<dir>/<sessionId>.jsonl) from the end. It never writes anything,
// and it does not read terminal output.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { splitAddress } from './chat-names.mjs'
import { closedChats, readWoken, sameName } from './desktop-chats.mjs'

const args = process.argv.slice(2)
// The name's words, quoted or not ("My puzzle game 2"); an option's value isn't one of them.
const target = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--')).join(' ').trim()
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? Number(args[i + 1]) : dflt
}
const maxChars = opt('chars', 3000)
const count = Math.max(1, Math.min(5, opt('count', 1)))

const out = (obj) => {
  process.stdout.write(JSON.stringify(obj, null, 1) + '\n')
  process.exit(0)
}

if (!target) out({ ok: false, error: 'usage: last-reply.mjs <session-name-or-id>' })

let agents = []
try {
  const claude = process.env.CLAUDE_BIN || 'claude'
  agents = JSON.parse(
    execFileSync(claude, ['agents', '--json', '--all'], { encoding: 'utf8', timeout: 30000 })
  )
} catch (e) {
  out({ ok: false, error: `claude agents --json failed: ${e.message}` })
}

const norm = (s) => String(s || '').toLowerCase().replace(/[\s_-]+/g, '')
const want = norm(target)
let matches = agents.filter((a) => a.sessionId === target || a.id === target || norm(a.name) === want)
if (!matches.length) {
  matches = agents.filter((a) => norm(a.name).includes(want))
}
// "🟢 Garden Plan" said as "Garden Plan", or the start of its id ("Garden Plan #1a2b3c4d", from send-guard.mjs).
if (!matches.length) {
  const { name, id } = splitAddress(target)
  matches = agents.filter((a) => (id ? a.sessionId?.startsWith(id) : a.name && sameName(a.name) === sameName(name)))
}
// A chat of the Claude app that isn't running (other people's computers; see sessions.mjs).
if (!matches.length && process.env.VOICE_USER_NAME)
  matches = closedChats({ known: readWoken().known }).filter((c) => c.sessionId === target || sameName(c.name) === sameName(target)).slice(0, 1)
if (!matches.length) {
  out({
    ok: false,
    error: `No local session matches "${target}". It may be a Remote Control or cloud session on another machine; ask it directly with SendMessage instead.`,
  })
}
// Prefer a live one, then the most recently started.
matches.sort((a, b) => (b.pid ? 1 : 0) - (a.pid ? 1 : 0) || (b.startedAt || 0) - (a.startedAt || 0))
const s = matches[0]

const projects = path.join(os.homedir(), '.claude', 'projects')
let file = null
for (const dir of fs.readdirSync(projects)) {
  const f = path.join(projects, dir, `${s.sessionId}.jsonl`)
  if (fs.existsSync(f)) {
    file = f
    break
  }
}
if (!file) out({ ok: false, error: `No transcript found for ${s.name} (${s.sessionId}).` })

// Read backwards in chunks until we have enough assistant text turns.
const fd = fs.openSync(file, 'r')
const size = fs.fstatSync(fd).size
const replies = []
let pos = size
let carry = ''
const CHUNK = 512 * 1024
while (pos > 0 && replies.length < count) {
  const len = Math.min(CHUNK, pos)
  pos -= len
  const buf = Buffer.alloc(len)
  fs.readSync(fd, buf, 0, len, pos)
  const text = buf.toString('utf8') + carry
  const lines = text.split('\n')
  carry = pos > 0 ? lines.shift() : ''
  for (let i = lines.length - 1; i >= 0 && replies.length < count; i--) {
    const line = lines[i]
    if (!line.includes('"assistant"')) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o.type !== 'assistant' || o.isSidechain) continue
    const t = (o.message?.content || [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
      .trim()
    if (t) replies.push({ at: o.timestamp, text: t.length > maxChars ? t.slice(-maxChars) : t, truncated: t.length > maxChars })
  }
  if (size - pos > 32 * 1024 * 1024) break
}
fs.closeSync(fd)

out({
  ok: true,
  session: s.name,
  live: Boolean(s.pid),
  status: s.status || null,
  state: s.state || null,
  otherMatches: matches.slice(1, 4).map((m) => m.name),
  replies: replies.reverse(),
})
