import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { projectRoot } from '#services/paths'

/**
 * How long he talks to Underboss, per day and per mode, for the app's Voice Usage page (Menawer, 2026-12-11: "how
 * much time is left, how much I use, and usage per day, like Apple's Screen Time"). Counted here, on the computer, so
 * it works with his own keys as well as a friend's voice credit:
 *   - voice: Fake real-time, from the phone's heartbeat while it runs (POST /api/handsfree every 30 s; a gap over
 *     75 s counts as stopped, so a phone that vanished adds nothing);
 *   - pro: Real-time, each Live call connection's length (liveg.ts Relay.close).
 * Seconds per local day (the computer's time zone), kept 120 days in storage/voice-usage.json (memory only in tests).
 */
export type UsageMode = 'voice' | 'pro'
export type UsageDay = { date: string; voice: number; pro: number }

export const KEEP_DAYS = 120
const BEAT_GAP_MS = 75_000
const file = () => path.join(projectRoot(), 'storage', 'voice-usage.json')
const persist = process.env.NODE_ENV !== 'test'

let days: Record<string, { voice: number; pro: number }> = {}
let loaded = false
let saveTimer: ReturnType<typeof setTimeout> | undefined
let lastBeat = 0

const pad = (n: number) => String(n).padStart(2, '0')
/** "2026-12-11" in the computer's own time zone. */
export const dayKey = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const nextMidnight = (t: number) => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
}

function load() {
  if (loaded) return
  loaded = true
  if (!persist) return
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'))
    if (j && typeof j.days === 'object') days = j.days
  } catch {}
}

function save() {
  if (!persist) return
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    const tmp = `${file()}.tmp`
    fs.promises
      .mkdir(path.dirname(file()), { recursive: true })
      .then(() => fs.promises.writeFile(tmp, JSON.stringify({ v: 1, days }), { mode: 0o600 }))
      .then(() => fs.promises.rename(tmp, file()))
      .catch((e) => logger.warn({ err: String(e) }, 'voice usage: could not save'))
  }, 2000)
}

/** Adds the time between `from` and `to` to `mode`, split at midnight so a late call counts on both days. */
export function addUsage(mode: UsageMode, from: number, to: number) {
  if (!(to > from)) return
  load()
  let t = from
  while (t < to) {
    const end = Math.min(to, nextMidnight(t))
    const key = dayKey(t)
    const d = (days[key] ??= { voice: 0, pro: 0 })
    d[mode] = Math.round((d[mode] + (end - t) / 1000) * 10) / 10
    t = end
  }
  const oldest = dayKey(to - KEEP_DAYS * 86_400_000)
  for (const k of Object.keys(days)) if (k < oldest) delete days[k]
  save()
}

/** The phone's Fake real-time heartbeat (on) or its stop (off). */
export function handsFreeBeat(on: boolean, now = Date.now()) {
  if (lastBeat && now - lastBeat <= BEAT_GAP_MS) addUsage('voice', lastBeat, now)
  lastBeat = on ? now : 0
}

/** The last `n` days, oldest first, today last (days with no use are zeros). */
export function usageDays(n: number, now = Date.now()): UsageDay[] {
  load()
  const out: UsageDay[] = []
  const today = new Date(now)
  for (let i = n - 1; i >= 0; i--) {
    const key = dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i, 12).getTime())
    const d = days[key]
    out.push({ date: key, voice: Math.round(d?.voice ?? 0), pro: Math.round(d?.pro ?? 0) })
  }
  return out
}

/** The first day anything was counted (the page says "since …"). */
export function usageSince(): string | null {
  load()
  return Object.keys(days).sort()[0] ?? null
}

/** Tests only. */
export function resetUsage() {
  days = {}
  loaded = true
  lastBeat = 0
}
