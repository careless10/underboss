import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import app from '@adonisjs/core/services/app'
import logger from '@adonisjs/core/services/logger'
import { projectRoot } from '#services/paths'

/**
 * Ringing and notifying Android phones without Google (Menawer, 2026-12-12: the Honor has no Play
 * services, so no push). The phone keeps one small connection open to this bridge
 * (GET /api/ring/line, RingLine.kt in a foreground service) and the bridge writes one JSON line per
 * item on it. Every item is kept until the phone says it has it (POST /api/ring/state), because a
 * connection can be dead without either side knowing: it's sent again when the phone reconnects.
 * A ring older than RING_MS is no longer a call; it arrives as a missed call with its text.
 */
export type RingItem = {
  id: string
  type: 'ring' | 'missed' | 'notify'
  from: string
  text: string
  at: number
}
type Send = (line: object) => void

export const RING_MS = 10 * 60_000
export const KEEP_MS = 12 * 3600_000
/** A phone that hasn't been connected for this long doesn't count as one that can be rung. */
export const SEEN_MS = 24 * 3600_000
const MAX_WAITING = 20

type Phone = { seenAt: number }
const file = () => path.join(projectRoot(), 'storage', 'ring-phones.json')
const onDisk = () => !app.inTest
let phones: Record<string, Phone> | null = null
const lines = new Map<string, Send>()
const waiting = new Map<string, RingItem[]>()

function load() {
  if (phones) return phones
  phones = {}
  if (onDisk()) {
    try {
      phones = JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, Phone>
    } catch {}
  }
  return phones
}
function save() {
  if (!onDisk()) return
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), JSON.stringify(phones), { mode: 0o600 })
  } catch {}
}

export const isPhoneId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f-]{16,64}$/i.test(id)

/** The phone's line is open. Returns what to call when it closes. */
export function openLine(phone: string, send: Send, now = Date.now()) {
  load()[phone] = { seenAt: now }
  save()
  lines.set(phone, send)
  for (const item of current(phone, now)) send(item)
  logger.info({ phone: phone.slice(0, 8), waiting: waiting.get(phone)?.length ?? 0 }, 'ring line: open')
  return (closedAt = Date.now()) => {
    if (lines.get(phone) === send) lines.delete(phone)
    if (load()[phone]) load()[phone].seenAt = closedAt
    save()
  }
}

/** Still worth delivering; a ring that waited too long has become a missed call. */
function current(phone: string, now: number) {
  const list = (waiting.get(phone) ?? [])
    .filter((i) => now - i.at < KEEP_MS)
    .map((i) => (i.type === 'ring' && now - i.at >= RING_MS ? { ...i, type: 'missed' as const } : i))
  waiting.set(phone, list)
  return list
}

/** The person signed out on that phone, or switched ringing off there. */
export function forgetPhone(phone: string) {
  delete load()[phone]
  waiting.delete(phone)
  lines.delete(phone)
  save()
}

const reachable = (now: number) => Object.entries(load()).filter(([id, p]) => lines.has(id) || now - p.seenAt < SEEN_MS).map(([id]) => id)

/** Some Android phone can be rung: connected now, or within the last day (it gets it when it's back). */
export const canRingPhones = (now = Date.now()) => reachable(now).length > 0
export const ringPhonesStatus = () => ({ known: Object.keys(load()).length, connected: lines.size })

/** Sends an item to every phone, now or when its line is back. Returns how many phones get it. */
function push(type: 'ring' | 'notify', from: string, text: string, now: number) {
  const item: RingItem = { id: crypto.randomUUID(), type, from, text: text.slice(0, 1500), at: now }
  const to = reachable(now)
  for (const phone of to) {
    waiting.set(phone, [...current(phone, now), item].slice(-MAX_WAITING))
    lines.get(phone)?.(item)
  }
  if (to.length) logger.info({ type, phones: to.length, connected: to.filter((p) => lines.has(p)).length }, 'ring line: sent')
  return to.length
}
export const ringPhones = (from: string, text: string, now = Date.now()) => push('ring', from, text, now)
export const notifyPhones = (title: string, body: string, now = Date.now()) => push('notify', title, body, now)

export type RingState = 'ringing' | 'shown' | 'answered' | 'declined' | 'missed'
export const RING_STATES: RingState[] = ['ringing', 'shown', 'answered', 'declined', 'missed']

/** What happened to an item on a phone. Any state means it arrived; answered or declined stops the others. */
export function ringState(phone: string, id: string, state: RingState) {
  waiting.set(phone, (waiting.get(phone) ?? []).filter((i) => i.id !== id))
  logger.info({ phone: phone.slice(0, 8), state }, 'ring line: phone says')
  if (state === 'answered' || state === 'declined') stopRinging(id, phone)
}

/** Answered somewhere else, or he is on a call already: the phones stop ringing. */
export function stopRinging(id?: string, except?: string) {
  for (const phone of Object.keys(load())) {
    if (phone === except) continue
    const list = waiting.get(phone) ?? []
    const gone = list.filter((i) => i.type === 'ring' && (!id || i.id === id))
    if (gone.length) waiting.set(phone, list.filter((i) => !gone.includes(i)))
    if (id || lines.has(phone)) lines.get(phone)?.({ type: 'stop', ...(id ? { id } : {}) })
  }
}

/** Tests only. */
export function resetRingLine() {
  phones = {}
  lines.clear()
  waiting.clear()
}
