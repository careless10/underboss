import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { chatHistory } from '#services/chat_history'
import hub, { type HubEvent, type HubEventBody } from '#services/event_hub'
import { projectRoot } from '#services/paths'
import { markSpoken } from '#services/spoken'

/**
 * Which recent replies he did NOT hear: never read aloud, or cut off too early to count (services/spoken.ts). For "read me
 * the messages I didn't hear" (Menawer by voice, 2026-12-14: "it should go back only a little, not through old messages");
 * the coordinator asks through `tools/unheard.mjs`.
 *
 * Its own small list, not Chat's history: that keeps 60 entries, which was 25 minutes on a busy afternoon.
 * Left out, because reading them out would be noise:
 *  - "sent" and "got it" lines, and answers to what he typed or recorded in Chat (he reads those there);
 *  - the same words heard in another reply;
 *  - a question its session has asked again since;
 *  - while Voice or a call is on: what came in the last minutes, which is about to be read to him anyway.
 * Saved in storage/replies.json (newest KEEP, one day); tests keep it in memory only.
 */
type Event = HubEventBody & { at: number }
export type Reply = { id: string; at: number; from: string | null; state: string; text: string; typed?: true; mark?: 'heard' | 'cut' | 'settled'; markedAt?: number }
export type Replies = { list: Reply[]; typed: string[] }

const KEEP = 200
const DAY_MS = 24 * 60 * 60_000
/** With Voice or a call on, a reply this new (or just cut off) is still waiting for his next pause. */
export const WAITING_MS = 2 * 60_000
export const UNHEARD = { minutes: 60, max: 5 }

/** `replies` after one hub event. */
export function note(replies: Replies, e: Event): Replies {
  switch (e.type) {
    case 'turn.queued':
      return e.source === 'text' || e.note ? { ...replies, typed: [...replies.typed, e.id].slice(-KEEP) } : replies
    case 'turn.completed': {
      if (!e.text?.trim() || replies.list.some((r) => r.id === e.id)) return replies
      const typed = e.origin === 'user' && replies.typed.includes(e.id)
      const reply: Reply = { id: e.id, at: e.at, from: e.target, state: e.state, text: e.text, ...(typed ? { typed } : {}) }
      return { ...replies, list: [...replies.list, reply].filter((r) => e.at - r.at < DAY_MS).slice(-KEEP) }
    }
    case 'turn.settled':
      // The helper said its newer reply, or the person's own words, settled it (services/reading.ts): not missed, not read.
      return { ...replies, list: replies.list.map((r) => (r.id === e.id && r.mark !== 'heard' ? { ...r, mark: 'settled' as const, markedAt: e.at } : r)) }
    case 'turn.spoken': {
      // Cut off without saying whether it counts (apps before this): they read an early one again themselves.
      const mark = e.status === 'cut' && e.heard === false ? 'cut' : 'heard'
      return { ...replies, list: replies.list.map((r) => (r.id === e.id ? { ...r, mark, markedAt: e.at } : r)) }
    }
    default:
      return replies
  }
}

const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const asks = (r: Reply) => r.state === 'question' || r.state === 'blocked'

/** `live`: Voice or a call is on. `older`: how many more from the last day, before these. `waiting`: about to be read to him. */
export function unheardFrom(list: Reply[], now: number, { minutes = UNHEARD.minutes, max = UNHEARD.max, live = false } = {}) {
  const heard = new Set(list.filter((r) => r.mark === 'heard').map((r) => words(r.text)))
  const open = list.filter(
    (r, i) =>
      r.mark !== 'heard' && r.mark !== 'settled' && !r.typed && r.state !== 'sent' && r.state !== 'ack' && now - r.at < DAY_MS && !heard.has(words(r.text)) &&
      !list.slice(i + 1).some((later) => words(later.text) === words(r.text) || (asks(r) && asks(later) && r.from !== null && later.from === r.from))
  )
  const soon = (r: Reply) => live && now - Math.max(r.at, r.markedAt ?? 0) < WAITING_MS
  const ready = open.filter((r) => !soon(r))
  const replies = ready.filter((r) => now - r.at <= minutes * 60_000).slice(-max)
  return { replies, older: ready.length - replies.length, waiting: open.length - ready.length }
}

const file = () => path.join(projectRoot(), 'storage', 'replies.json')
const persist = process.env.NODE_ENV !== 'test'
let state: Replies = { list: [], typed: [] }
// Replies given to the coordinator to read out, by the turn whose answer carries them.
const carried = new Map<string, string[]>()

/** What he didn't hear. `turn`: the coordinator's turn that will read them to him; once he has heard its answer, they count as heard. */
export function unheard(now: number, opts: { minutes?: number; max?: number; live?: boolean } = {}, turn: string | null = null) {
  const found = unheardFrom(state.list, now, opts)
  if (turn && found.replies.length) {
    carried.set(turn, found.replies.map((r) => r.id))
    if (carried.size > 20) carried.delete(carried.keys().next().value!)
  }
  return found
}

/**
 * For the smart queue (services/reading.ts): what Voice may still read to him. Never marked, not an answer to what he typed,
 * not a "sent"/"got it", from the last `minutes`; the newest `max`, oldest first.
 */
export function notReadYet(now: number, { minutes = 30, max = 8, list = state.list } = {}) {
  return list.filter((r) => !r.mark && !r.typed && r.state !== 'sent' && r.state !== 'ack' && now - r.at < minutes * 60_000).slice(-max)
}

let timer: ReturnType<typeof setTimeout> | null = null
function save() {
  if (!persist || timer) return
  timer = setTimeout(() => {
    timer = null
    const tmp = `${file()}.tmp`
    fs.promises
      .writeFile(tmp, JSON.stringify(state), { mode: 0o600 })
      .then(() => fs.promises.rename(tmp, file()))
      .catch((error) => logger.warn({ err: (error as Error).message }, 'replies: not saved'))
  }, 1000)
}

/** One hub event into the list (the listener below; tests call it directly instead of publishing real replies). */
export function rememberReply(e: Event) {
  const next = note(state, e)
  if (next !== state) {
    state = next
    save()
  }
  if (e.type !== 'turn.spoken' || (e.status === 'cut' && e.heard === false)) return
  const ids = carried.get(e.id)
  carried.delete(e.id)
  for (const id of ids ?? []) markSpoken(id, 'read', e.via)
}
export function clearRepliesForTests() {
  if (!persist) state = { list: [], typed: [] }
}

if (persist) {
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'))
    if (Array.isArray(j?.list) && Array.isArray(j?.typed)) state = j
  } catch {}
  // Chat's history fills in what came before the first save.
  if (!state.list.length) for (const e of chatHistory()) state = note(state, e)
}
hub.on('event', (e: HubEvent) => rememberReply(e))
