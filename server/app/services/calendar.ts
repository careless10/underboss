import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'

/**
 * His Google calendars for the phone's Calendar tab (Menawer, 2026-11-21). The coordinator reads
 * and changes them by voice through the google-workspace MCP connection; the tab only reads, so the
 * bridge goes straight to Google Calendar's REST API with the sign-ins that connection already keeps
 * in ~/.google-mcp/ (accounts.json → tokens/<account>.json: a refresh token and its app's client id
 * and secret). Nothing new to sign in to; the tokens stay in memory and are never logged.
 * An account whose sign-in has expired is listed in `failed`; re-link it in google-workspace-mcp.
 */
export type CalEvent = {
  id: string
  account: string
  /** The calendar's name when it isn't the account's own (a shared one, Holidays in Kuwait). */
  calendar?: string
  title: string
  /** ISO time, or a date (YYYY-MM-DD) for an all-day event. */
  start: string
  end: string
  allDay: boolean
  location?: string
  link?: string
}

const DIR = () => process.env.GOOGLE_MCP_DIR || path.join(os.homedir(), '.google-mcp')
type Account = { name: string; tokenPath: string }

async function accounts(): Promise<Account[]> {
  const raw = JSON.parse(await fs.readFile(path.join(DIR(), 'accounts.json'), 'utf8')) as { accounts?: Record<string, { tokenPath?: string }> }
  return Object.entries(raw.accounts ?? {}).map(([name, a]) => ({ name, tokenPath: a.tokenPath || path.join(DIR(), 'tokens', `${name}.json`) }))
}

const tokens = new Map<string, { value: string; until: number }>()
async function accessToken(acc: Account): Promise<string> {
  const hit = tokens.get(acc.name)
  if (hit && hit.until > Date.now()) return hit.value
  const t = JSON.parse(await fs.readFile(acc.tokenPath, 'utf8')) as { client_id?: string; client_secret?: string; refresh_token?: string }
  if (!t.client_id || !t.client_secret || !t.refresh_token) throw new Error('no saved sign-in')
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: t.client_id, client_secret: t.client_secret, refresh_token: t.refresh_token, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(15_000),
  })
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string }
  if (!res.ok || !body.access_token) throw new Error(`sign-in refused (${body.error ?? res.status})`)
  tokens.set(acc.name, { value: body.access_token, until: Date.now() + Math.max(60, (body.expires_in ?? 3600) - 120) * 1000 })
  return body.access_token
}

type GEvent = {
  id: string
  status?: string
  summary?: string
  location?: string
  htmlLink?: string
  start?: { date?: string; dateTime?: string }
  end?: { date?: string; dateTime?: string }
}

/** One Google event as the phone shows it (cancelled ones dropped). */
export function toCalEvent(account: string, e: GEvent, calendar?: { id: string; name?: string; primary?: boolean }): CalEvent | null {
  if (e.status === 'cancelled' || !e.start || !e.end) return null
  const allDay = Boolean(e.start.date && !e.start.dateTime)
  const start = e.start.dateTime ?? e.start.date
  const end = e.end.dateTime ?? e.end.date
  if (!start || !end) return null
  return {
    // keyed by calendar, so a calendar shared by two accounts (Holidays in Kuwait) shows once
    id: `${calendar?.id ?? account}:${e.id}`,
    account,
    calendar: calendar && !calendar.primary ? calendar.name : undefined,
    title: e.summary?.trim() || '(No title)',
    start,
    end,
    allDay,
    location: e.location || undefined,
    link: e.htmlLink || undefined,
  }
}

async function google<T>(acc: Account, url: string): Promise<T> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken(acc)}` }, signal: AbortSignal.timeout(20_000) })
  if (res.status === 401) tokens.delete(acc.name)
  if (!res.ok) throw new Error(`Google Calendar answered ${res.status}`)
  return (await res.json()) as T
}

type Cal = { id: string; name?: string; primary?: boolean }
const calendars = new Map<string, { at: number; list: Cal[] }>()
/** The calendars he has switched on in Google Calendar for this account (cached 10 min). */
async function shownCalendars(acc: Account): Promise<Cal[]> {
  const hit = calendars.get(acc.name)
  if (hit && Date.now() - hit.at < 600_000) return hit.list
  const body = await google<{ items?: { id: string; summary?: string; summaryOverride?: string; primary?: boolean; selected?: boolean; hidden?: boolean }[] }>(
    acc,
    'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250'
  )
  const list = (body.items ?? []).filter((c) => c.primary || (c.selected && !c.hidden)).map((c) => ({ id: c.id, name: c.summaryOverride || c.summary, primary: c.primary }))
  calendars.set(acc.name, { at: Date.now(), list })
  return list
}

async function accountEvents(acc: Account, from: Date, to: Date): Promise<CalEvent[]> {
  const out: CalEvent[] = []
  for (const cal of await shownCalendars(acc)) {
    // up to 4 pages of 250 (a month of a busy calendar); Google lists an event that started before `from` if it is still going
    let pageToken: string | undefined
    for (let page = 0; page < 4; page++) {
      const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250' })
      if (pageToken) q.set('pageToken', pageToken)
      const body = await google<{ items?: GEvent[]; nextPageToken?: string }>(acc, `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events?${q}`)
      for (const e of body.items ?? []) {
        const ev = toCalEvent(acc.name, e, cal)
        if (ev) out.push(ev)
      }
      pageToken = body.nextPageToken
      if (!pageToken) break
    }
  }
  return out
}

/**
 * The range the Calendar tab asks for: `from` a local date (YYYY-MM-DD, the bridge's time zone,
 * Asia/Kuwait) or today, and 1–62 days (a month grid is 42). Since build 82 the tab moves between
 * days, weeks and months; older builds send only `days` and get today on, as before.
 */
export function calendarRange(input: { from?: unknown; days?: unknown }, now = new Date()): { from: Date; days: number } {
  const days = Math.min(62, Math.max(1, Math.floor(Number(input.days)) || 14))
  const m = typeof input.from === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.from) : null
  const from = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(now)
  const real = m && from.getFullYear() === Number(m[1]) && from.getMonth() === Number(m[2]) - 1 && from.getDate() === Number(m[3]) // no 2026-13-45 rolling over
  if (!real || Math.abs(from.getTime() - now.getTime()) > 5 * 366 * 86_400_000) from.setTime(now.getTime())
  from.setHours(0, 0, 0, 0)
  return { from, days }
}

const cache = new Map<string, { at: number; value: { events: CalEvent[]; accounts: string[]; failed: string[] } }>()

/** Events of every connected account from `from` for `days` days, by start time; cached 60 s (the last 12 ranges). */
export async function listEvents(from: Date, days: number) {
  const key = `${from.toISOString()}|${days}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.value
  const to = new Date(from.getTime() + days * 86_400_000)
  let accs: Account[] = []
  try {
    accs = await accounts()
  } catch {
    return { events: [], accounts: [], failed: ['(no Google accounts connected on this computer)'] }
  }
  const results = await Promise.allSettled(accs.map((a) => accountEvents(a, from, to)))
  const events: CalEvent[] = []
  const seen = new Set<string>()
  const failed: string[] = []
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      for (const e of r.value) if (!seen.has(e.id) && seen.add(e.id)) events.push(e)
    }
    else {
      failed.push(accs[i].name)
      logger.warn({ account: accs[i].name, err: (r.reason as Error)?.message }, 'calendar: could not read an account')
    }
  })
  events.sort((a, b) => sortKey(a) - sortKey(b))
  const value = { events, accounts: accs.map((a) => a.name), failed }
  for (const [k, v] of cache) if (Date.now() - v.at >= 60_000) cache.delete(k)
  cache.delete(key)
  cache.set(key, { at: Date.now(), value })
  while (cache.size > 12) cache.delete(cache.keys().next().value!)
  return value
}

/** All-day events sort at the start of their day (local time), timed ones by their start. */
export function sortKey(e: CalEvent) {
  return e.allDay ? new Date(`${e.start}T00:00:00`).getTime() - 1 : new Date(e.start).getTime()
}
