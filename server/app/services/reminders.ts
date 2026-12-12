import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import hub from '#services/event_hub'
import { projectRoot } from '#services/paths'
import env from '#start/env'

/**
 * Reminders he sets by voice ("remind me at 5 to call Ali", "صحني الساعة ٦"): kept here, and
 * turned into a real iPhone alarm (AlarmKit, iOS 26+: rings on silent and in Focus, with Stop and
 * Snooze) by the Voice app, which reports back once the alarm is scheduled on the phone. If no
 * phone confirms one (an older iOS, alarms not allowed, the app not running), the bridge itself
 * rings him or says it on the call when the time comes (deliverDue, started in start/reminders.ts).
 *
 * Times are the computer's own local time (Kuwait for Menawer; a friend's bridge runs in theirs).
 */
export type Reminder = {
  id: string // a UUID, also the iPhone alarm's id
  at: number // when, ms since epoch
  text: string
  createdAt: number
  by: 'voice' | 'app'
  status: 'pending' | 'done' | 'cancelled'
  alarmOn?: number // when a phone confirmed it scheduled the alarm
  deliveredBy?: 'phone' | 'call' | 'ring' | 'notification'
}

/** On for everyone (2026-12-12: only Menawer's bridge had LIVEG_REMINDERS=1, so every friend's refused them). LIVEG_REMINDERS=0 turns them off. */
export const remindersEnabled = () => env.get('LIVEG_REMINDERS') !== '0'

const MAX_AHEAD_MS = 60 * 86_400_000 // two months
const KEEP_OLD_MS = 2 * 86_400_000
const file = () => process.env.VOICE_REMINDERS_FILE || path.join(projectRoot(), 'storage', 'reminders.json') // the override is for tests

let list: Reminder[] | null = null
/** Tests only: forget the loaded list so the next read comes from file() again. */
export function forgetLoadedReminders() {
  list = null
}
function load(): Reminder[] {
  if (list) return list
  try {
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8'))
    list = Array.isArray(saved) ? saved : []
  } catch {
    list = []
  }
  return list!
}
function save() {
  const now = Date.now()
  list = load().filter((r) => r.status === 'pending' || now - r.at < KEEP_OLD_MS)
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(file(), JSON.stringify(list, null, 2), { mode: 0o600 })
  hub.publish({ type: 'reminders', pending: list.filter((r) => r.status === 'pending').length })
}

/** Pending reminders, soonest first. */
export const pendingReminders = () => load().filter((r) => r.status === 'pending').sort((a, b) => a.at - b.at)

/**
 * Ids he cancelled (kept two days), so phones remove those alarms. Only these: a reminder that is
 * done (its time came) may be ringing or snoozed on the phone right now, and must not be cut off.
 */
export const cancelledReminderIds = () => load().filter((r) => r.status === 'cancelled').map((r) => r.id)

/**
 * When a reminder is for, from what the voice passed: "time" as local "YYYY-MM-DD HH:MM" (24 h),
 * or "in_minutes". Pure, for tests. An error says what to ask him.
 */
export function reminderTime(args: { time?: unknown; in_minutes?: unknown }, now: number): { at: number } | { error: string } {
  const mins = Number(args.in_minutes)
  if (args.in_minutes !== undefined && args.in_minutes !== null && args.in_minutes !== '' && Number.isFinite(mins)) {
    if (mins < 1) return { error: 'That is less than a minute from now.' }
    if (mins * 60_000 > MAX_AHEAD_MS) return { error: 'That is more than two months away.' }
    return { at: now + Math.round(mins) * 60_000 }
  }
  const m = String(args.time ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/)
  if (!m) return { error: 'No time was given. Ask him when.' }
  const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime()
  if (!Number.isFinite(at)) return { error: 'That is not a real date and time. Ask him when.' }
  if (at <= now) return { error: 'That time has already passed. Ask him which day he means.' }
  if (at - now > MAX_AHEAD_MS) return { error: 'That is more than two months away.' }
  return { at }
}

/** "Thursday 12 November, 5:00 PM", plus "(in 2 h 55 min)" when it's within a day. */
export function spokenWhen(at: number, now: number): string {
  const d = new Date(at)
  const day = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const mins = Math.round((at - now) / 60_000)
  const soon = mins > 0 && mins < 24 * 60 ? ` (in ${mins >= 60 ? `${Math.floor(mins / 60)} h ` : ''}${mins % 60} min)` : ''
  return `${day}, ${time}${soon}`
}

/** The current local date and time, for the voice's instructions ("Thursday 12 November 2026, 14:05"). */
export function localNow(now = Date.now()): string {
  const d = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${pad(d.getHours())}:${pad(d.getMinutes())} (${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())})`
}

export function addReminder(at: number, text: string, by: Reminder['by']): Reminder {
  const r: Reminder = { id: crypto.randomUUID(), at, text: text.trim().slice(0, 200) || 'Reminder', createdAt: Date.now(), by, status: 'pending' }
  load().push(r)
  save()
  logger.info({ id: r.id, at: new Date(at).toISOString(), by }, 'reminders: set')
  return r
}

export function cancelReminder(id: string): Reminder | null {
  const r = load().find((x) => x.id === id && x.status === 'pending')
  if (!r) return null
  r.status = 'cancelled'
  save()
  logger.info({ id }, 'reminders: cancelled')
  return r
}

/** A phone scheduled the iPhone alarm for it: at the time, the phone rings, not the bridge. */
export function markAlarmScheduled(id: string): boolean {
  const r = load().find((x) => x.id === id && x.status === 'pending')
  if (!r) return false
  if (!r.alarmOn) {
    r.alarmOn = Date.now()
    save()
    logger.info({ id }, 'reminders: alarm scheduled on the phone')
  }
  return true
}

/**
 * Reminders whose time has come. Each is handed to `deliver` once (unless a phone alarm already
 * covers it) and marked done. `deliver` says how it reached him.
 */
export async function deliverDue(deliver: (r: Reminder, lateMs: number) => Promise<Reminder['deliveredBy']>, now = Date.now()) {
  const due = load().filter((r) => r.status === 'pending' && r.at <= now)
  if (!due.length) return
  for (const r of due) {
    r.status = 'done'
    if (r.alarmOn) {
      r.deliveredBy = 'phone'
      logger.info({ id: r.id }, 'reminders: due, the phone alarm rings it')
      continue
    }
    try {
      r.deliveredBy = await deliver(r, now - r.at)
      logger.info({ id: r.id, how: r.deliveredBy, lateMs: now - r.at }, 'reminders: due, no phone alarm: delivered by the bridge')
    } catch (error) {
      logger.warn({ id: r.id, error: String(error) }, 'reminders: delivering failed')
    }
  }
  save()
}

/** "2026-11-26 15:00", local time: what the coordinator passes back and can check against. */
function stamp(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * Reminders for the voice coordinator (tools/reminder.mjs → POST /local/reminders), so "حط منبه
 * الخميس الساعة ٣" works in Fake real-time, Tap and Chat too, not only on a Live call. Same store
 * and the same iPhone alarms as the Live voice's set_reminder. Setting the same time and text
 * twice (a retried command) keeps one. Cancel takes the number from list (1 = the soonest).
 */
export function reminderCommand(
  input: { action?: unknown; time?: unknown; in_minutes?: unknown; text?: unknown; number?: unknown },
  now = Date.now()
): { status: number; body: Record<string, unknown> } {
  const action = String(input.action ?? 'list')
  const show = (r: Reminder) => ({ when: spokenWhen(r.at, now), at: stamp(r.at), text: r.text, alarmOnPhone: Boolean(r.alarmOn) })
  if (action === 'set') {
    const when = reminderTime({ time: input.time, in_minutes: input.in_minutes }, now)
    if ('error' in when) return { status: 400, body: { ok: false, error: when.error, now: localNow(now) } }
    const text = String(input.text ?? '').trim().slice(0, 200) || 'Reminder'
    const same = pendingReminders().find((r) => r.at === when.at && r.text === text)
    if (same) return { status: 200, body: { ok: true, already: true, set: show(same) } }
    return { status: 200, body: { ok: true, set: show(addReminder(when.at, text, 'voice')) } }
  }
  if (action === 'list') return { status: 200, body: { ok: true, now: localNow(now), reminders: pendingReminders().map((r, i) => ({ number: i + 1, ...show(r) })) } }
  if (action === 'cancel') {
    const n = Number(input.number)
    const r = Number.isInteger(n) && n >= 1 ? pendingReminders()[n - 1] : undefined
    if (!r) return { status: 404, body: { ok: false, error: 'There is no such reminder now. Run list and ask him which one.' } }
    cancelReminder(r.id)
    return { status: 200, body: { ok: true, cancelled: show(r) } }
  }
  return { status: 400, body: { ok: false, error: 'action: set, list or cancel' } }
}
