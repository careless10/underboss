import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { featureState } from '#services/features'
import { closeHiddenBrowser, findBrowser, watchPage, type Answer } from '#services/hidden_browser'
import { projectRoot } from '#services/paths'
import { inKuwait } from '#services/phone_actions'

/**
 * A table at a restaurant (Menawer by voice, 2026-12-13: check the free times first, in the background, then "I found a
 * table at this time", and open the page on the phone only after the person's OK, with day, time and people filled in).
 *
 * This only ever reads. The person presses the last button on the restaurant's own page, so nothing here can book.
 * The helper's command is tools/restaurants.mjs. What it must not get wrong is checked here, not asked of it: the page
 * opens only after the person answered, and only for a time the restaurant showed as free.
 *
 * - HyperWait: the page fills in only inside a browser, so it's opened in a hidden one (hidden_browser.ts) and the
 *   answers the page itself gets are read. Never their /api/ directly (their robots.txt).
 * - Eat App: the times are in the page as it's sent, so a plain request is enough.
 * - SevenRooms: its terms forbid automated reading. Only its page is opened, by the person.
 */
export interface Restaurant {
  id: string
  name: string
  ar: string
  area: string
  phone?: string
  system: 'hyperwait' | 'eatapp' | 'sevenrooms'
  slug: string
  /** The most people it takes online, when that's known. */
  max?: number
  /** On HyperWait only for its queue at the door: no tables to book online. */
  walkin?: true
  also?: string[]
}
/** What the restaurant's page said: free times, other days with any (both as instants), or why there are none. */
export interface Seen {
  free: number[]
  otherDays?: number[]
  min?: number
  max?: number
  /** It stopped taking table bookings online. */
  closed?: boolean
  /** The last day that can be booked yet, YYYY-MM-DD. */
  until?: string
}
interface Check {
  id: string
  r: Restaurant
  people: number
  evening: string
  target: number
  free: number[]
  /** When the helper got this: the person's OK has to come after. */
  toldAt: number
}

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
// Kuwait has no summer time. Every restaurant in the list is there, so nothing here depends on the computer's clock setting.
const OFFSET = 3 * HOUR
/** Until 5 in the morning it's still the evening before: "Thursday at half past midnight" is Thursday night. */
const NIGHT_ENDS = 5 * HOUR
const KEEP_MS = 2 * MIN
/** Older than this, the times are looked up again before a page opens. */
const STALE_MS = 20 * MIN
/** Longer than this and the helper goes on without the answer; it comes later as a note. */
const QUICK_MS = 4000
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

const local = (at: number) => new Date(at + OFFSET)
const ymd = (at: number) => local(at).toISOString().slice(0, 10)
const midnight = (day: string) => Date.parse(`${day}T00:00:00Z`) - OFFSET
/** The evening a time belongs to. */
export const eveningOf = (at: number) => ymd(at - NIGHT_ENDS)
const hhmm = (at: number) => local(at).toISOString().slice(11, 16)

/** "8:15 PM", and for the hours after midnight which night is meant. */
export function sayTime(at: number) {
  const d = local(at)
  const h = d.getUTCHours()
  const t = `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
  return h * HOUR < NIGHT_ENDS ? `${t} (after midnight, still ${DAYS[new Date(`${eveningOf(at)}T00:00:00Z`).getUTCDay()]} night)` : t
}
export function sayDay(day: string, now = Date.now()) {
  const d = new Date(`${day}T00:00:00Z`)
  const rel = day === eveningOf(now) ? 'today, ' : day === eveningOf(now + DAY) ? 'tomorrow, ' : ''
  return `${rel}${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}

/** "today", "thursday" or 2026-12-17. A weekday is the next one, today included. Null: not a day. */
export function readDay(raw: string, now = Date.now()): string | null {
  const s = raw.trim().toLowerCase()
  const today = eveningOf(now)
  if (s === 'today' || s === 'tonight') return today
  if (s === 'tomorrow') return eveningOf(now + DAY)
  const w = s.length >= 3 ? DAYS.findIndex((d) => d.toLowerCase().startsWith(s)) : -1
  if (w >= 0) return ymd(midnight(today) + ((w - new Date(`${today}T00:00:00Z`).getUTCDay() + 7) % 7) * DAY)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && ymd(midnight(s) || 0) === s ? s : null
}
/** "20:00", "8pm" or "8:30 pm" as minutes after midnight. A bare "8" is refused: it could be either. */
export function readTime(raw: string): number | null {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(raw.trim())
  if (!m || (!m[2] && !m[3])) return null
  let h = Number(m[1])
  const min = Number(m[2] ?? 0)
  if (m[3] ? h < 1 || h > 12 : h > 23) return null
  if (m[3]) h = (h % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0)
  return min > 59 ? null : h * 60 + min
}
export const instant = (evening: string, minutes: number) => midnight(evening) + (minutes * MIN < NIGHT_ENDS ? DAY : 0) + minutes * MIN

/** The nearest free time first, then up to two others, earlier and later, at least half an hour apart. */
export function options(free: number[], target: number): number[] {
  const near = [...free].sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || b - a)
  const pick = near.slice(0, 1)
  const apart = (at: number) => pick.every((p) => Math.abs(p - at) >= 30 * MIN)
  for (const side of [(at: number) => at < near[0], (at: number) => at > near[0], () => true]) {
    const next = pick.length < 3 && near.find((at) => side(at) && apart(at))
    if (next) pick.push(next)
  }
  return pick
}

// --- The pages ---------------------------------------------------------------------------------------------------------

/** The restaurant's own page with what's known filled in. HyperWait ignores the day and the people without a time. */
export function pageUrl(r: Restaurant, people: number, at: number, lang = 'en') {
  const day = ymd(at)
  if (r.system === 'hyperwait') return `https://hyperwait.com/${r.slug}?${new URLSearchParams({ src: 'other', reserve: '1', date: day, partySize: String(people), at: new Date(at).toISOString(), lang: lang === 'ar' ? 'ar' : 'en' })}`
  if (r.system === 'eatapp') return `https://eatapp.co/reserve/${r.slug}?${new URLSearchParams({ covers: String(people), date: day })}`
  return `https://www.sevenrooms.com/explore/${r.slug}/reservations/create/search/?${new URLSearchParams({ date: day, party_size: String(people), start_time: hhmm(at) })}`
}

/** What a HyperWait page got for itself, made into times. Answers for another number of people are ignored. */
/** `day`: the date the page was opened for, whose answer must be there. Null: not enough yet. */
export function fromHyperwait(got: Answer[], people: number, evening: string, day = evening): Seen | null {
  const config = got.find((g) => /\/reservations\/config(\?|$)/.test(g.url))?.json
  if (config && config.enabled !== true) return { free: [], closed: true }
  const limits = config ? { min: Number(config.minPartySize) || 1, max: Number(config.maxPartySize) || 99, until: String(config.publicThrough ?? '') } : {}
  if (config && (people < limits.min! || people > limits.max!)) return { free: [], ...limits }
  const mine = got.filter((g) => g.json?.partySize === people)
  const times = (slots: any) => (Array.isArray(slots) ? slots : []).map((s: any) => Date.parse(s?.at)).filter(Number.isFinite)
  const days = mine.filter((g) => Array.isArray(g.json.days)).flatMap((g) => g.json.days.flatMap((d: any) => times(d.slots)))
  const full = mine.filter((g) => Array.isArray(g.json.slots))
  if (!full.some((g) => g.json.date === day)) return null
  const all = [...new Set([...full.flatMap((g) => times(g.json.slots)), ...days])]
  const free = all.filter((at) => eveningOf(at) === evening)
  if (!free.length && !mine.some((g) => Array.isArray(g.json.days))) return null // the other days are on their way
  return { free, otherDays: all.filter((at) => eveningOf(at) !== evening), ...limits }
}

async function readHyperwait(r: Restaurant, people: number, evening: string, target: number): Promise<Seen> {
  const got = await watchPage({
    url: pageUrl(r, people, target),
    want: (u) => new URL(u).hostname === 'hyperwait.com' && new RegExp(`/api/r/${r.slug}/reservations/(config|availability)`).test(u),
    enough: (g) => fromHyperwait(g, people, evening, ymd(target)) !== null,
  })
  const seen = fromHyperwait(got, people, evening, ymd(target))
  if (!seen) throw new Error('The page showed no times.')
  return seen
}

/**
 * The free times in an Eat App page. When nothing is free it shows the next day with tables instead, in the same place, and
 * for a group it doesn't take, times for a smaller one (seen 2026-12-13 for 9 at a place that takes 6): so the times count
 * only when the page has this number of people chosen, and each belongs to the day in its own value. Null: not a booking page.
 */
export function fromEatapp(html: string, people: number): { times: number[]; min?: number; max?: number } | null {
  const times = [...html.matchAll(/<input\b[^>]*\bname="start_time"[^>]*>/g)]
    .filter((m) => /data-available="true"/.test(m[0]))
    .map((m) => Date.parse(/\bvalue="([^"]+)"/.exec(m[0])?.[1] ?? ''))
    .filter(Number.isFinite)
  const choice = /<select\b[^>]*\bname="covers"[\s\S]*?<\/select>/.exec(html)?.[0]
  if (!choice) return times.length || !/unable to accept/i.test(html) ? null : { times: [] } // a day it isn't open for bookings
  const sizes = [...choice.matchAll(/<option\b[^>]*\bvalue="(\d+)"/g)].map((m) => Number(m[1]))
  const chosen = [...choice.matchAll(/<option\b[^>]*>/g)].some((m) => /\bselected\b/.test(m[0]) && m[0].includes(`value="${people}"`))
  if (!sizes.length) return null
  return { times: chosen ? times : [], min: Math.min(...sizes), max: Math.max(...sizes) }
}
async function eatappDay(r: Restaurant, people: number, at: number) {
  const res = await fetch(pageUrl(r, people, at), { signal: AbortSignal.timeout(12_000), headers: { 'accept-language': 'en' } })
  const page = res.ok ? fromEatapp(await res.text(), people) : null
  if (!page) throw new Error(`The page didn't show times (${res.status}).`)
  return page
}
async function readEatapp(r: Restaurant, people: number, evening: string, target: number): Promise<Seen> {
  const noon = midnight(evening) + 12 * HOUR
  // After midnight is the next day's page. It matters only to someone asking for late.
  const late = target >= midnight(evening) + 21 * HOUR
  const [page, next] = await Promise.all([eatappDay(r, people, noon), late ? eatappDay(r, people, noon + DAY).catch(() => null) : null])
  const all = [...new Set([...page.times, ...(next?.times ?? [])])]
  return { free: all.filter((at) => eveningOf(at) === evening), otherDays: all.filter((at) => eveningOf(at) !== evening), min: page.min, max: page.max }
}

// --- What the helper asks ----------------------------------------------------------------------------------------------

type Wires = {
  /** Did the person say something after this moment? */
  spokeAfter: (at: number) => boolean
  /** Says something to the helper later, as its next turn. */
  note: (text: string) => void
  /** Opens a page on the phone in a running conversation; false when there's none. */
  open: (url: string, title: string) => boolean
  read: Record<'hyperwait' | 'eatapp', (r: Restaurant, people: number, evening: string, target: number) => Promise<Seen>>
}

const ID = /^[a-z0-9-]{2,120}$/
export function readList(file = path.join(projectRoot(), 'coordinator', 'restaurants.json')): { country: string; restaurants: Restaurant[] } {
  try {
    const l = JSON.parse(fs.readFileSync(file, 'utf8'))
    const ok = l.restaurants.filter((r: any) => ID.test(r?.id) && ID.test(r.slug) && r.name && ['hyperwait', 'eatapp', 'sevenrooms'].includes(r.system))
    return { country: String(l.country ?? ''), restaurants: ok }
  } catch (e) {
    logger.warn({ error: (e as Error).message }, 'restaurants: no readable list')
    return { country: '', restaurants: [] }
  }
}

export class Restaurants {
  #checks = new Map<string, Check>()
  #looks = new Map<string, { at: number; seen: Promise<Seen> }>()
  #n = 0
  #wires: Wires = {
    spokeAfter: () => false,
    note: () => {},
    open: () => false,
    read: { hyperwait: readHyperwait, eatapp: readEatapp },
  }
  wire(w: Partial<Wires>) {
    this.#wires = { ...this.#wires, ...w }
  }
  constructor(private list = readList) {}

  /** The list is of Kuwait's restaurants, so only computers there have this. `RESTAURANTS=off` hides it. */
  get available() {
    return env.get('RESTAURANTS') !== 'off' && inKuwait() && this.list().restaurants.length > 0
  }

  view(now = Date.now()) {
    const all = this.list().restaurants
    const line = (r: Restaurant) => ({ id: r.id, name: r.name, ar: r.ar, area: r.area, ...(r.also ? { also: r.also.join(', ') } : {}) })
    return {
      now: `${sayDay(eveningOf(now), now)}, ${hhmm(now)}`,
      canCheck: all.filter((r) => r.system !== 'sevenrooms' && !r.walkin).map(line),
      pageOnly: all.filter((r) => r.system === 'sevenrooms').map(line),
      noTablesOnline: all.filter((r) => r.walkin).map(line),
    }
  }

  /** The times, or `checking` when that takes longer: then they come as a note. */
  async check(id: string, dayRaw: string, timeRaw: string, peopleRaw: unknown, now = Date.now(), quickMs = QUICK_MS) {
    const r = this.list().restaurants.find((x) => x.id === id)
    if (!r) throw new Error('No restaurant with this id: take one from `list`. If theirs isn\'t there, say you can\'t check that one yet.')
    const evening = readDay(dayRaw, now)
    if (!evening) throw new Error('--day is today, tomorrow, a weekday or YYYY-MM-DD.')
    const minutes = readTime(timeRaw)
    if (minutes === null) throw new Error('--time is like 20:00 or 8:30pm. If they said no time, ask them.')
    const people = Number(peopleRaw)
    if (!Number.isInteger(people) || people < 1 || people > 50) throw new Error('--people is a whole number. If they said none, ask them.')
    const target = instant(evening, minutes)
    if (target < now - 15 * MIN) throw new Error(`${sayDay(evening, now)} at ${sayTime(target)} has passed. Ask which day they mean.`)
    const about = { restaurant: r.name, arabic: r.ar, area: r.area, asked: `${sayDay(evening, now)} at ${sayTime(target)}, ${people} ${people === 1 ? 'person' : 'people'}` }
    const phone = r.phone ? { phone: r.phone } : {}
    if (r.walkin) return { ...about, tables: 'not online', next: "This restaurant takes no table bookings online: people join a queue when they get there. Say that, and that you can check another restaurant. Don't open its page for a booking." }
    if (r.max && people > r.max) return this.#tooMany(about, r.max, phone)
    if (r.system === 'sevenrooms') {
      const c = this.#keep(r, people, evening, target, [])
      return { ...about, ...phone, id: c.id, times: 'not visible', next: `You can't see this restaurant's free times. Say so, and that you can open its booking page for them to look. After their yes: node <this tool> open ${c.id}` }
    }
    const read = this.#look(r, people, evening, target, now)
    const result = read.then(
      (seen) => this.#answer(r, people, evening, target, seen, about, phone),
      (e) => {
        logger.warn({ restaurant: r.id, error: e.message }, 'restaurants: no times')
        const c = this.#keep(r, people, evening, target, [])
        return { ...about, ...phone, id: c.id, times: 'not visible', next: `The times couldn't be read just now. Say you couldn't see them, and that you can open its booking page for them to look. After their yes: node <this tool> open ${c.id}` }
      }
    )
    let timer: NodeJS.Timeout
    const first = await Promise.race([result, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), quickMs)))])
    clearTimeout(timer!)
    if (first) return first
    void result.then((res) => this.#wires.note(`[bridge note] The free times they asked for (node tools/restaurants.mjs check): ${JSON.stringify(res)}\nTell them now, as your reply. state=question, target=none.`))
    return { ...about, checking: true, next: 'Looking: it takes up to half a minute, and a [bridge note] then brings you the times. Reply now with one short line that you are checking (state=ack). Don\'t run this again for it, and don\'t guess a time.' }
  }

  /** The page on their phone. Only after they answered, and only for a time that was free. */
  open(id: string, timeRaw = '', lang = 'en', now = Date.now()) {
    const c = this.#checks.get(id)
    if (!c) throw new Error('This check is gone. Run `check` again.')
    if (now - c.toldAt > STALE_MS) throw new Error('These times are old by now. Run `check` again, and ask them again only if the time they chose is gone.')
    if (!this.#wires.spokeAfter(c.toldAt)) throw new Error("They haven't answered yet. Tell them what you found and ask; open the page only after their yes.")
    let at = c.target
    if (c.free.length) {
      const minutes = readTime(timeRaw)
      const want = minutes === null ? null : instant(c.evening, minutes)
      if (want === null || !c.free.includes(want)) throw new Error(`Say which free time they chose, as "HH:MM". Free: ${c.free.map(hhmm).join(', ')}.`)
      at = want
    }
    const url = pageUrl(c.r, c.people, at, lang)
    const title = `${c.r.name} · ${DAYS[new Date(`${c.evening}T00:00:00Z`).getUTCDay()]}${c.free.length ? ` ${sayTime(at).replace(/ \(.*/, '')}` : ''}`
    const opened = this.#wires.open(url, title)
    logger.info({ restaurant: c.r.id, system: c.r.system, opened }, 'restaurants: page for the person')
    const filled = c.r.system === 'hyperwait' && c.free.length ? 'The day, the time and the number of people are filled in.' : c.r.system === 'eatapp' ? `The day and the number of people are filled in; they tap ${c.free.length ? sayTime(at) : 'the time'} themselves.` : 'They check the day, the time and the number of people there themselves.'
    return {
      restaurant: c.r.name,
      booking: `${sayDay(c.evening, now)}${c.free.length ? ` at ${sayTime(at)}` : ''}, ${c.people} ${c.people === 1 ? 'person' : 'people'}`,
      opened,
      ...(opened ? {} : { link: url, title }),
      next: `${opened ? 'The page is open on their phone.' : `The page has NOT opened: they are in Chat. End your reply with [[link: ${url} | ${title}]] on a line of its own. It shows as a button under your reply, so say "tap the button below", never that the page is open or on their screen.`} ${filled} It is NOT booked yet: they finish on the page (name, number, the last button). Say that, and say it's booked only once they tell you so.`,
    }
  }

  stop() {
    closeHiddenBrowser()
  }

  #look(r: Restaurant, people: number, evening: string, target: number, now: number) {
    // Which page is read depends on how late they want it, so early and late are kept apart.
    const key = `${r.id} ${people} ${evening} ${target >= midnight(evening) + 21 * HOUR}`
    const had = this.#looks.get(key)
    if (had && now - had.at < KEEP_MS) return had.seen
    for (const [k, v] of this.#looks) if (now - v.at > KEEP_MS) this.#looks.delete(k)
    const t0 = Date.now()
    const seen = this.#wires.read[r.system as 'hyperwait' | 'eatapp'](r, people, evening, target)
    this.#looks.set(key, { at: now, seen })
    seen.then(
      (s) => logger.info({ restaurant: r.id, free: s.free.length, closed: s.closed, ms: Date.now() - t0 }, 'restaurants: looked'),
      () => this.#looks.delete(key)
    )
    return seen
  }

  #keep(r: Restaurant, people: number, evening: string, target: number, free: number[]) {
    const c: Check = { id: `r${++this.#n}`, r, people, evening, target, free, toldAt: Date.now() }
    this.#checks.set(c.id, c)
    while (this.#checks.size > 20) this.#checks.delete(this.#checks.keys().next().value!)
    return c
  }

  #tooMany(about: object, max: number, phone: object) {
    return { ...about, ...phone, times: 'none', next: `Online it takes at most ${max} ${max === 1 ? 'person' : 'people'}. Say so${'phone' in phone ? ', and that for more they can call (give the number)' : ''}. Don't suggest splitting the group.` }
  }

  #answer(r: Restaurant, people: number, evening: string, target: number, seen: Seen, about: object, phone: object) {
    if (seen.closed) return { ...about, ...phone, times: 'none', next: 'It takes no table bookings online right now. Say so, and that you can check another restaurant.' }
    if (seen.max && people > seen.max) return this.#tooMany(about, seen.max, phone)
    if (seen.min && people < seen.min) return { ...about, ...phone, times: 'none', next: `Online it takes ${seen.min} people or more. Say so.` }
    const now = Date.now()
    const free = seen.free.filter((at) => at > now).sort((a, b) => a - b)
    if (!free.length) {
      const days = [...new Set((seen.otherDays ?? []).filter((at) => at > now).map(eveningOf))].sort()
      const near = days.sort((a, b) => Math.abs(midnight(a) - midnight(evening)) - Math.abs(midnight(b) - midnight(evening))).slice(0, 3).sort()
      const tooFar = seen.until && evening > seen.until ? ` It only opens bookings up to ${sayDay(seen.until, now)} so far.` : ''
      return { ...about, ...phone, times: 'none that evening', ...(near.length ? { otherDaysWithTables: near.map((d) => sayDay(d, now)) } : {}), next: `Nothing is free online that evening.${tooFar} Say so${near.length ? ', name the other days, and ask whether to check one of them' : ' and offer to check another day or restaurant'}.` }
    }
    const c = this.#keep(r, people, evening, target, free)
    const pick = options(free, target)
    return {
      ...about,
      id: c.id,
      ...(pick[0] === target ? { exact: true } : {}),
      nearest: { time: hhmm(pick[0]), say: sayTime(pick[0]) },
      ...(pick.length > 1 ? { others: pick.slice(1).map((at) => ({ time: hhmm(at), say: sayTime(at) })) } : {}),
      next: `Tell them the nearest time first, then the others, and ask if you should open the booking page for one of them (state=question). Nothing is booked or held. Only after their yes: node <this tool> open ${c.id} <time, like ${hhmm(pick[0])}> [ar for an Arabic page]. A different time they ask for: run check again with it.`,
    }
  }
}

const restaurants = new Restaurants()
export default restaurants

/** The helper's instructions for this, with the path of its command. Empty where it isn't available. */
export function restaurantNotes(tool: string): string {
  if (!restaurants.available) return ''
  return [
    '## A table at a restaurant',
    '',
    "You can find a free table at restaurants in Kuwait and open the restaurant's own booking page on their phone. You never book: they press the last button themselves.",
    '',
    `1. \`node ${tool} list\` (Bash): the restaurants. \`canCheck\`: you can see their free times. \`pageOnly\`: you can only open their page. \`noTablesOnline\`: a queue at the door, nothing to book. Match the name they said to one \`id\`, in either language; if two fit (branches), ask which. Not there: say you can't check that one yet.`,
    '2. You need the day, the time and how many people. Ask for what is missing, in one question. "Tonight" without a time: ask.',
    `3. \`node ${tool} check <id> --day <today|tomorrow|thursday|YYYY-MM-DD> --time <20:00> --people <2>\`. The day is the evening they mean: half past midnight on Thursday night is \`--day thursday --time 00:30\`. Do what \`next\` in its answer says.`,
    `4. They said yes to a time: \`node ${tool} open <id of the check> <time>\`. It refuses before they have answered. A yes to one time is not a yes to another.`,
    '5. Afterwards say in one line what to finish on the page. If they later say it went through, offer a reminder. Never say "booked" before they do.',
    '',
    'Only say times the check gave you; never guess one, and never say a table is held.',
  ].join('\n')
}
/** For the feature list: nothing to say where it works, null where this computer doesn't have it. */
export const restaurantState = () => (restaurants.available ? (findBrowser() ? '' : 'Without Chrome or Edge on this computer, some restaurants\' times can\'t be read.') : null)
featureState('restaurants', restaurantState)
