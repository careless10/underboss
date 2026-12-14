import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import hub, { type HubEvent } from '#services/event_hub'
import { projectRoot } from '#services/paths'

/**
 * "Needs you" (the Smart Queue, reworked 2026-11-21 from a design by Fable 5.2 at Menawer's request):
 * the sessions that are stopped waiting for him right now, and it empties itself.
 *
 * Before, every update was kept for 24 h: 95 items in 11 h, of which 49 were answers and "done"
 * notices he had already heard (also in Chat) and 39 questions already answered but kept greyed;
 * only 7 still needed him. Now:
 *  - Only two kinds of item, at most one of each per session:
 *    - ask: a session's own question or block (`turn.completed`, origin peer, with a target);
 *    - problem: a session he couldn't reach, a request that failed, or the voice itself blocked.
 *  - Never: answers, done, info, sent/ack, or anything in reply to his own request (he is in that
 *    conversation; a dropped call's unsaid replies already reach him through `unsaidOnClose`).
 *    A reply to him that says X is blocked only refreshes an ask that already exists.
 *  - A newer ask from the same session replaces the text (the old one goes into `earlier`, max 3),
 *    `count` goes up, `since` stays.
 *  - Resolved = deleted: his own request delivered to X, X sends a `done`, he dismisses it; a problem
 *    when X is reached or answers, or (the voice's own) on the next normal reply.
 *  - Expiry: asks 12 h after their last update, problems 1 h.
 * `classify` (push.ts's urgent / summary / hold rules) is unchanged. The routes, response shapes and
 * the hub `queue` event keep their old form, so older app builds and the web bell still work: every
 * item is `urgent`, and `counts()` puts all open items under `urgent`.
 */
export type QueuePriority = 'urgent' | 'normal' | 'low'
export type QueueItem = {
  id: string
  from: string | null
  text: string
  state: string
  priority: QueuePriority
  /** Last update. */
  at: number
  /** When this session started waiting. */
  since: number
  /** How many asks were folded into this item. */
  count: number
  /** Earlier texts of the same wait, newest first (at most 3). */
  earlier?: string[]
  slot: 'ask' | 'problem'
  /** Seen in the list (old builds dim it); doesn't change the count. */
  read: boolean
}

const ASK_KEEP_MS = 12 * 3600_000
const PROBLEM_KEEP_MS = 3600_000
const MAX_ITEMS = 50
const URGENT = new Set(['blocked', 'question', 'error'])
const NORMAL = new Set(['done', 'answer'])

const file = () => process.env.QUEUE_FILE || path.join(projectRoot(), 'storage', 'queue.json')
let items: QueueItem[] | null = null

export const norm = (s: string | null | undefined) =>
  String(s ?? '')
    .replace(/\s*\[[^\]]*\]\s*$/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')

/**
 * The old 24-hour log (items without `since`) becomes "Needs you": a backup is written first, then
 * only open, unhandled questions and blocks from a session, under 12 h old, are kept, one per session.
 */
export function migrate(old: Array<Partial<QueueItem> & { handled?: boolean }>, now = Date.now()): QueueItem[] {
  const open = old
    .filter((i) => (i.state === 'blocked' || i.state === 'question') && !i.handled && i.from && (i.at ?? 0) >= now - ASK_KEEP_MS)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const bySession = new Map<string, QueueItem>()
  for (const i of open) {
    const key = norm(i.from)
    const prev = bySession.get(key)
    if (prev) {
      prev.earlier = [prev.text, ...(prev.earlier ?? [])].slice(0, 3)
      prev.text = String(i.text ?? '')
      prev.state = String(i.state)
      prev.at = i.at!
      prev.count++
    } else {
      bySession.set(key, { id: i.id ?? crypto.randomBytes(8).toString('hex'), from: i.from!, text: String(i.text ?? ''), state: String(i.state), priority: 'urgent', at: i.at!, since: i.at!, count: 1, slot: 'ask', read: false })
    }
  }
  return [...bySession.values()]
}

function load(): QueueItem[] {
  if (items) return items
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Array<Partial<QueueItem> & { handled?: boolean }>
    if (raw.some((i) => typeof i.since !== 'number')) {
      const backup = `${file()}.before-rework-2026-11-21`
      if (!fs.existsSync(backup)) fs.copyFileSync(file(), backup)
      items = migrate(raw)
      logger.info({ before: raw.length, after: items.length }, 'queue: migrated to "Needs you"')
      save()
    } else {
      items = raw as QueueItem[]
    }
  } catch {
    items = []
  }
  return items
}
/** Forget the in-memory list so the next call reads storage/queue.json again (tests). */
export function reloadFromDisk() {
  items = null
}
function save() {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), JSON.stringify(items), { mode: 0o600 })
  } catch (error) {
    logger.warn({ err: error }, 'queue: could not save')
  }
}
function prune(now = Date.now()) {
  const list = load()
  const kept = list.filter((i) => i.at >= now - (i.slot === 'problem' ? PROBLEM_KEEP_MS : ASK_KEEP_MS)).slice(-MAX_ITEMS)
  if (kept.length !== list.length) {
    items = kept
    save()
  }
  return items!
}

/** A chat got another name (services/chat_names.ts): what it asked stays under the new one. Returns how many. */
export function renameInQueue(from: string, to: string): number {
  const theirs = load().filter((i) => i.from && norm(i.from) === norm(from))
  for (const i of theirs) i.from = to
  if (theirs.length) changed()
  return theirs.length
}

/** Old shape kept for older builds and the web bell: everything open counts as urgent. */
export function counts() {
  return { urgent: prune().length, normal: 0, low: 0 }
}
function changed() {
  save()
  hub.publish({ type: 'queue', ...counts() })
}

/** Newest first (same millisecond: the one added later first). */
export function listQueue(): QueueItem[] {
  return prune()
    .map((item, n) => ({ item, n }))
    .sort((a, b) => b.item.at - a.item.at || b.n - a.n)
    .map((x) => x.item)
}

export function markRead(id: string): boolean {
  const item = load().find((i) => i.id === id)
  if (!item) return false
  item.read = true
  save()
  return true
}
export function markAllRead() {
  for (const i of load()) i.read = true
  save()
}
/** Empty the whole list (the app's "Clear all"); returns how many were removed. Nothing else is touched. */
export function clearQueue(): number {
  const n = load().length
  items = []
  changed()
  return n
}
/** Dismiss one (the Voice app only; nothing else is touched). */
export function removeItem(id: string): boolean {
  const list = load()
  const next = list.filter((i) => i.id !== id)
  if (next.length === list.length) return false
  items = next
  changed()
  return true
}

/**
 * How important an update is for push.ts (notify now / summary / hold), or null when it's only the
 * plumbing confirming itself. Unchanged by the "Needs you" rework.
 */
export function classify(e: HubEvent): QueuePriority | null {
  if (e.type === 'delivery') return e.status === 'failed' ? 'urgent' : null
  if (e.type === 'turn.failed') return 'urgent'
  if (e.type !== 'turn.completed' || !e.text) return null
  if (e.state === 'sent' || e.state === 'ack') return null
  if (URGENT.has(e.state)) return 'urgent'
  if (NORMAL.has(e.state)) return 'normal'
  return 'low'
}

/** What an event adds to "Needs you", if anything. */
export function qualifies(e: HubEvent): { slot: 'ask' | 'problem'; from: string | null; text: string; state: string } | null {
  if (e.type === 'delivery' && e.status === 'failed') {
    return { slot: 'problem', from: e.to, text: `Couldn't reach ${e.to.replace(/-/g, ' ')}${e.detail ? `: ${e.detail}` : ''}`, state: 'error' }
  }
  if (e.type === 'turn.failed') return { slot: 'problem', from: null, text: `Your request didn't go through: ${e.error}`, state: 'error' }
  if (e.type !== 'turn.completed' || !e.text) return null
  if (!e.target && e.state === 'blocked') return { slot: 'problem', from: null, text: e.text, state: 'blocked' }
  if (e.target && e.origin === 'peer' && (e.state === 'blocked' || e.state === 'question')) return { slot: 'ask', from: e.target, text: e.text, state: e.state }
  return null
}

const find = (slot: 'ask' | 'problem', from: string | null) => load().find((i) => i.slot === slot && norm(i.from) === norm(from))

export function addFromEvent(e: HubEvent): QueueItem | null {
  // A reply to his own request that says X is blocked or asking only refreshes X's open ask.
  if (e.type === 'turn.completed' && e.origin === 'user' && e.target && (e.state === 'blocked' || e.state === 'question') && e.text) {
    const open = find('ask', e.target)
    if (open) {
      open.text = e.text.slice(0, 4000)
      open.at = e.at
      changed()
    }
    return open ?? null
  }
  const q = qualifies(e)
  if (!q) return null
  prune()
  const existing = find(q.slot, q.from)
  if (existing) {
    if (existing.text !== q.text) existing.earlier = [existing.text, ...(existing.earlier ?? [])].slice(0, 3)
    existing.text = q.text.slice(0, 4000)
    existing.state = q.state
    existing.at = e.at
    existing.count++
    existing.read = false
    changed()
    return existing
  }
  const item: QueueItem = { id: crypto.randomBytes(8).toString('hex'), from: q.from, text: q.text.slice(0, 4000), state: q.state, priority: 'urgent', at: e.at, since: e.at, count: 1, slot: q.slot, read: false }
  load().push(item)
  changed()
  return item
}

const origins = new Map<string, 'user' | 'peer'>() // turn id → who started it (delivery events don't say)

/**
 * Deletes what an event resolves, before it's added: X's ask when his own request reaches X or X
 * sends `done`; X's problem when X is reached or answers; the voice's own problem on the next
 * normal reply to him. Returns how many were removed.
 */
export function resolveFromEvent(e: HubEvent): number {
  if (e.type === 'turn.started') {
    origins.set(e.id, e.origin)
    if (origins.size > 300) origins.delete(origins.keys().next().value!)
    return 0
  }
  const list = load()
  let drop: (i: QueueItem) => boolean = () => false
  if (e.type === 'delivery' && e.status === 'delivered') {
    const x = norm(e.to)
    const his = origins.get(e.id) === 'user'
    drop = (i) => norm(i.from) === x && (i.slot === 'problem' || (his && i.slot === 'ask'))
  } else if (e.type === 'turn.completed') {
    const x = e.target ? norm(e.target) : null
    const finished = e.origin === 'peer' && e.state === 'done'
    const voiceFine = e.origin === 'user' && e.state !== 'blocked' && e.state !== 'error' // the voice works again
    drop = (i) =>
      (x !== null && norm(i.from) === x && (i.slot === 'problem' || (finished && i.slot === 'ask'))) || (voiceFine && i.slot === 'problem' && i.from === null)
  }
  const kept = list.filter((i) => !drop(i))
  const n = list.length - kept.length
  if (n) {
    items = kept
    logger.info({ removed: n, by: e.type }, 'queue: tidied (answered, reached or finished)')
    changed()
  }
  return n
}

hub.on('event', (e: HubEvent) => {
  try {
    resolveFromEvent(e)
    addFromEvent(e)
  } catch (error) {
    logger.warn({ err: error }, 'queue: could not add')
  }
})
