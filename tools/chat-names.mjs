// One rule for "which chat is meant", whatever it is called: used by the hook that fills in the address before a message
// goes out (send-guard.mjs), by the other tools, and by the bridge (server/app/services/chat_names.ts).
// Why (14 Dec 2026, a tester's PC): Claude delivers only to a chat's exact name. The chat was "🟢 Garden Plan", the
// helper wrote "Garden Plan", and nothing arrived. So the address is never left to the model: it says which chat, this
// finds it in Claude's own list. Reads only.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

/** The letters and digits of a name, in any script: no emoji, dots, spaces, case or Arabic vowel marks, and one form of ا ي ه. */
export const plain = (s) =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '')

/** Two names with the same key are the same name said differently. A name of only emoji is its own key. */
export const nameKey = (s) => plain(s) || String(s ?? '').trim()

/** "Garden Plan [3fa9c1]" (Claude's mark) and "Garden Plan #1a2b3c4d" (ours: the start of the chat's id). */
export function splitAddress(to) {
  const text = String(to ?? '').trim()
  const [, ref] = text.match(/\s\[([0-9a-f]{4,12})\]$/i) ?? []
  const [, id] = text.match(/(?:^|\s)#([0-9a-f]{8})$/i) ?? text.match(/^([0-9a-f]{8})(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i) ?? []
  return { name: text.replace(/\s\[[0-9a-f]{4,12}\]$/i, '').replace(/(^|\s)#[0-9a-f]{8}$/i, '').trim(), ref: ref?.toLowerCase() ?? null, id: id?.toLowerCase() ?? null }
}

/** How to say which of several chats with one name: goes back in as `to`. */
export const pointer = (chat) => `${chat.name} #${String(chat.sessionId).slice(0, 8)}`

/**
 * The chat meant by `said`. `chats`: [{ name, sessionId, live }]; `aliases`: [{ alias, session }]; `book`: the names each
 * chat had before ({ [sessionId]: { name, was } }). A running one beats a closed one, the exact name one that only sounds
 * the same, a real name a nickname. Never a guess: more than one left = 'many'.
 */
export function resolveChat(said, chats, { aliases = [], book = {} } = {}) {
  const { name, id } = splitAddress(said)
  const whole = String(said ?? '').trim()
  const pick = (list) => {
    const all = [...new Map(list.map((c) => [c.sessionId ?? c.name, c])).values()]
    return all.length > 1 ? { kind: 'many', chats: all } : all.length ? { kind: 'one', chat: all[0] } : null
  }
  const named = (n) => {
    if (!n) return null
    const exact = (c) => c.name === n
    const same = (c) => nameKey(c.name) === nameKey(n)
    const live = chats.filter((c) => c.live)
    const closed = chats.filter((c) => !c.live)
    return pick(live.filter(exact)) ?? pick(live.filter(same)) ?? pick(closed.filter(exact)) ?? pick(closed.filter(same))
  }
  const byId = id && pick(chats.filter((c) => String(c.sessionId ?? '').toLowerCase().startsWith(id)))
  if (byId) return byId
  const alias = () => aliases.filter((a) => nameKey(a.alias) === nameKey(name)).map((a) => named(a.session)).find(Boolean)
  const before = () => {
    const ids = Object.entries(book).filter(([, b]) => b.was?.some((w) => nameKey(w) === nameKey(name))).map(([k]) => k)
    const had = chats.filter((c) => ids.includes(c.sessionId))
    return pick(had.filter((c) => c.live)) ?? pick(had)
  }
  return named(whole) ?? named(name) ?? alias() ?? before() ?? { kind: 'none' }
}

/** Names Claude would read as something else than a name. */
const awkward = (name) => /\[[^\]]*\]\s*$/.test(name) || name !== name.trim() || name.length > 200 || name === 'main' || /^[a-z]+:/i.test(name)

/** What Claude's SendMessage needs for this chat: its exact name, or its inbox when another running one has the same name. */
export function addressOf(chat, live) {
  const alone = live.filter((c) => c.name === chat.name).length <= 1
  return (alone && !awkward(chat.name)) || !chat.inbox ? chat.name : `uds:${chat.inbox}`
}

const CLAUDE_HOME = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
const readJson = (file, otherwise) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) ?? otherwise
  } catch {
    return otherwise
  }
}
/** Where a running chat takes its messages (Claude Code's own note per process), or null: it can't be messaged. */
export const inboxOf = (pid) => {
  const s = readJson(path.join(CLAUDE_HOME(), 'sessions', `${pid}.json`), {})
  return typeof s.messagingSocketPath === 'string' && s.messagingSocketPath ? s.messagingSocketPath : null
}

/** Claude's own list as chats. */
export const asChats = (agents) =>
  agents
    .filter((a) => a?.name)
    .map((a) => ({ name: String(a.name), sessionId: a.sessionId ? String(a.sessionId) : null, live: Boolean(a.pid), pid: a.pid ?? null, folder: a.cwd ? String(a.cwd) : null, status: a.status ?? null, inbox: a.pid ? inboxOf(a.pid) : null }))

export const listAgents = (timeout = 20_000) =>
  new Promise((resolve, reject) =>
    execFile(process.env.CLAUDE_BIN || 'claude', ['agents', '--json', '--all'], { timeout, maxBuffer: 32e6, windowsHide: true }, (e, out) => {
      try {
        if (e) throw e
        resolve(JSON.parse(out))
      } catch (error) {
        reject(error)
      }
    }),
  )

/** Does the chat's inbox open? Nothing is written, so nothing appears in the chat. */
export const knock = (inbox, ms = 2000) =>
  new Promise((resolve) => {
    if (!inbox) return resolve(false)
    const s = net.connect({ path: inbox })
    const end = (ok) => {
      s.destroy()
      resolve(ok)
    }
    s.setTimeout(ms, () => end(false))
    s.once('connect', () => end(true))
    s.once('error', () => end(false))
  })

const storage = (name) => path.join(import.meta.dirname, '..', 'storage', name)
export const readBook = () => readJson(process.env.CHAT_NAMES_FILE || storage('chat-names.json'), {})
export const readAliases = () => readJson(process.env.ALIASES_FILE || storage('aliases.json'), [])
export const readHidden = () => readJson(process.env.HIDDEN_FILE || storage('hidden-sessions.json'), []).map?.(String) ?? []

const BOOK_MAX = 500
const WAS_MAX = 5
/** The book after a look at Claude's list, and who was renamed since the last one. The same object when nothing changed. */
export function noteNames(book, chats, now = Date.now()) {
  const renamed = []
  let next = book
  for (const c of chats) {
    if (!c.sessionId) continue
    const b = next[c.sessionId]
    if (b?.name === c.name) continue
    if (next === book) next = { ...book }
    if (b) renamed.push({ sessionId: c.sessionId, from: b.name, to: c.name })
    next[c.sessionId] = { name: c.name, was: b ? [...new Set([b.name, ...(b.was ?? [])])].filter((w) => w !== c.name).slice(0, WAS_MAX) : [], at: now }
  }
  const all = Object.entries(next)
  if (all.length > BOOK_MAX) next = Object.fromEntries(all.sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0)).slice(0, BOOK_MAX))
  return { book: next, renamed }
}
