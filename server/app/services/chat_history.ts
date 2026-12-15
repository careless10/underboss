import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import hub, { type HubEvent, type HubEventBody } from '#services/event_hub'
import { projectRoot } from '#services/paths'

/**
 * The Chat tab's history, kept on the bridge (Menawer, 2026-12-06: "keep at least the last 30 messages on the server,
 * so a new device like my iPad, or a reinstall, loads that history when it signs in instead of starting empty").
 * Before this, Chat lived only in each phone's chat-history.json and the hub's in-memory replay window, which a
 * bridge restart clears.
 *
 * Kept as the hub's own events (his words, quick lines, deliveries, replies, failures, and the read-aloud marks and labels),
 * so the app builds Chat from them with the code it already has: events_controller.ts sends them, marked as
 * replayed (seq 0), to a device that has no place in the stream yet, to every device after a bridge restart, and
 * once to each sign-in. The app files each one under its turn id, so one it already has is never shown twice.
 * Saved in storage/chat-history.json; tests keep it in memory only (they share storage/ with the live bridge).
 */
type ChatEvent = HubEventBody & { at: number; seq?: number }

/** Chat entries kept (the phone keeps 50 of its own); a read-aloud mark rides along with its reply. */
export const CHAT_KEEP = 60
/** A safety net on the file's size: past it the oldest entries go, whole. */
const MAX_CHARS = 1_000_000

/** Whether an event makes a Chat entry (what the app's store turns into a message). */
function makesEntry(e: ChatEvent): boolean {
  switch (e.type) {
    case 'turn.queued':
    case 'turn.quick':
      return Boolean(e.text?.trim())
    case 'delivery':
      return e.status === 'delivered'
    case 'turn.completed':
      return Boolean(e.text || e.links?.length || e.media?.length)
    case 'turn.failed':
      return true
    default:
      return false
  }
}
const kept = (e: ChatEvent) => makesEntry(e) || e.type === 'turn.spoken' || e.type === 'turn.settled' || e.type === 'turn.tag'

/** The history after `events` (tests, and catching up with the hub): only Chat's events, the last CHAT_KEEP entries. */
export function chatHistoryFrom(events: ChatEvent[], start: ChatEvent[] = []): ChatEvent[] {
  const list = [...start]
  for (const e of events) {
    if (!kept(e)) continue
    const { seq: _seq, ...rest } = e as HubEvent
    list.push(rest as ChatEvent)
  }
  let entries = list.filter(makesEntry).length
  let chars = list.reduce((n, e) => n + JSON.stringify(e).length, 0)
  while (list.length && (entries > CHAT_KEEP || (chars > MAX_CHARS && entries > 1))) {
    const first = list.shift()!
    if (makesEntry(first)) entries--
    chars -= JSON.stringify(first).length
  }
  // A read-aloud mark whose reply is gone is no use.
  while (list.length && !makesEntry(list[0])) list.shift()
  return list
}

const historyFile = () => path.join(projectRoot(), 'storage', 'chat-history.json')
const persist = process.env.NODE_ENV !== 'test'
let history: ChatEvent[] = []

function load() {
  if (!persist) return
  try {
    const j = JSON.parse(fs.readFileSync(historyFile(), 'utf8'))
    const events = Array.isArray(j?.events) ? j.events : []
    history = chatHistoryFrom(events.filter((e: any) => e && typeof e.type === 'string' && typeof e.at === 'number'))
  } catch {}
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
function save() {
  if (!persist || saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    const file = historyFile()
    const tmp = `${file}.tmp`
    fs.promises
      .mkdir(path.dirname(file), { recursive: true })
      .then(() => fs.promises.writeFile(tmp, JSON.stringify({ v: 1, events: history }), { mode: 0o600 }))
      .then(() => fs.promises.rename(tmp, file))
      .catch((error) => logger.warn({ err: (error as Error).message }, 'chat history: not saved'))
  }, 1000)
}

/** Adds Chat's events to the history (the hub listener below; tests call it directly instead of publishing real events). */
export function rememberChat(...events: ChatEvent[]) {
  if (!events.some(kept)) return
  history = chatHistoryFrom(events, history)
  save()
}

/** The history, oldest first, numbered 0 so the app treats each as replayed (never read aloud, no status line). */
export function chatHistory(): HubEvent[] {
  return history.map((e) => ({ ...e, seq: 0 }) as HubEvent)
}

/** Tests: start from an empty history. */
export function clearChatHistoryForTests() {
  if (!persist) history = []
}

load()
// Whatever the hub already holds that is newer than the saved file (it is loaded at boot, so normally nothing).
const lastAt = history.at(-1)?.at ?? 0
rememberChat(...hub.since(0).filter((e) => e.at > lastAt))
hub.on('event', (e: HubEvent) => {
  if (kept(e)) rememberChat(e)
})
