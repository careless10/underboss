import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import hub from '#services/event_hub'
import { projectRoot } from '#services/paths'

/**
 * How much of the Claude subscription's limits is used, for the app's "Claude usage" page (Menawer by voice, 14 Dec
 * 2026). Underboss and all of the person's chats share that subscription; when it's used up, everything stops.
 *  - **Asked** of this computer's own Claude: `claude -p "/usage"` answers without a model, costs nothing, and carries
 *    `usage_report.rate_limits` (documented as SDKUsageReport, "experimental: its shape may change"). No sign-in token is
 *    read here. Nothing comes for an API key, a `setup-token` sign-in or an older Claude: then the app shows no page.
 *  - **Heard** along the way: the helper's own stream brings `rate_limit_event` with the windows' use after its replies.
 *  - **Warned**: once per window at 80% and once at 95%, as a notification; the Live screen shows a line meanwhile.
 */
export interface Limit {
  kind: string // 'session' = the 5 hours, 'weekly_all', 'weekly_scoped' = one model
  percent: number
  resetsAt: number | null // ms
  scope: string | null // the model's name
}
export interface Limits {
  /** null: not known yet. false: this Claude has no such limits to show. */
  available: boolean | null
  at: number | null
  limits: Limit[]
}

const WARN_AT = [80, 95]
const OLD_MS = 5 * 60_000
const ASK_LIMIT_MS = 45_000
const file = () => process.env.CLAUDE_LIMITS_FILE || path.join(projectRoot(), 'storage', 'claude-limits.json')

type Saved = Limits & { warned: Record<string, number> }
let saved: Saved | null = null
function load(): Saved {
  if (saved) return saved
  try {
    const s = JSON.parse(fs.readFileSync(file(), 'utf8'))
    saved = { available: typeof s.available === 'boolean' ? s.available : null, at: Number(s.at) || null, limits: Array.isArray(s.limits) ? s.limits : [], warned: s.warned && typeof s.warned === 'object' ? s.warned : {} }
  } catch {
    saved = { available: null, at: null, limits: [], warned: {} }
  }
  return saved
}
function save() {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), JSON.stringify(load()), { mode: 0o600 })
  } catch {}
}
export const forgetLimits = () => void (saved = null) // tests

/** A window that has ended says nothing about the new one. */
const open = (l: Limit, now: number) => l.resetsAt === null || l.resetsAt > now
export const currentLimits = (now = Date.now()): Limits => {
  const s = load()
  return { available: s.available, at: s.at, limits: s.limits.filter((l) => open(l, now)) }
}

/** Claude says 12:59:59.6 for 13:00. */
const minute = (ms: number) => (ms > 0 ? Math.round(ms / 60_000) * 60_000 : null)

/** The rows of a `/usage` answer (one line of stream-json); null when this line isn't one. */
export function readUsage(line: string): Limit[] | 'none' | 'unknown' | null {
  let m: any
  try {
    m = JSON.parse(line)
  } catch {
    return null
  }
  // The end, and no report came before it: an account without such limits (or an error, which says nothing).
  if (m?.type === 'result') return m.is_error ? null : 'none'
  if (m?.type !== 'assistant' || !m.usage_report) return null
  const rows = m.usage_report.rate_limits?.limits
  if (!Array.isArray(rows)) return 'unknown' // Claude couldn't fetch them just now
  return rows
    .filter((r: any) => typeof r?.kind === 'string' && Number.isFinite(r.percent))
    .map((r: any) => ({
      kind: r.kind.slice(0, 40),
      percent: Math.min(100, Math.max(0, Math.round(r.percent))),
      resetsAt: minute(Date.parse(r.resets_at ?? '')),
      scope: typeof r.scope?.model?.display_name === 'string' ? r.scope.model.display_name.slice(0, 40) : null,
    }))
}

/** What `rate_limit_event` says: the same windows under other names, use from 0 to 1, seconds. */
const HEARD: Record<string, string> = { five_hour: 'session', seven_day: 'weekly_all' }
export function readEvent(info: any): Limit[] {
  return Object.entries(info?.unifiedWindows ?? {})
    .filter(([k, w]: [string, any]) => HEARD[k] && Number.isFinite(w?.utilization))
    .map(([k, w]: [string, any]) => ({ kind: HEARD[k], percent: Math.min(100, Math.max(0, Math.round(w.utilization * 100))), resetsAt: minute(w.resetsAt * 1000), scope: null }))
}

export interface Warning {
  limit: Limit
  step: number
}
/** Which warnings are due now; notes them in `warned` (by window and its end, so the next window warns again). */
export function dueWarnings(limits: Limit[], warned: Record<string, number>, now = Date.now()): Warning[] {
  const out: Warning[] = []
  for (const l of limits) {
    if (!open(l, now)) continue
    const step = WARN_AT.filter((s) => l.percent >= s).at(-1)
    // The end moves by a few seconds from answer to answer: to the hour is enough.
    const key = `${l.kind}:${l.scope ?? ''}:${l.resetsAt ? Math.round(l.resetsAt / 3_600_000) : ''}`
    if (!step || (warned[key] ?? 0) >= step) continue
    warned[key] = step
    out.push({ limit: l, step })
  }
  for (const k of Object.keys(warned)) {
    const end = Number(k.split(':').at(-1)) * 3_600_000
    if (end && end < now - 86_400_000) delete warned[k]
  }
  return out
}

/** "this week", "these 5 hours", "this week for Fable". */
export const windowName = (l: Limit) => (l.kind === 'session' ? 'the 5-hour limit' : l.scope ? `this week's ${l.scope} limit` : "this week's limit")
export function resetWords(at: number | null, now = Date.now()) {
  if (!at) return ''
  const d = new Date(at)
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === new Date(now).toDateString() || at - now < 12 * 3_600_000 ? `at ${time}` : `${d.toLocaleDateString('en-GB', { weekday: 'long' })} ${time}`
}

let notify: (m: { title: string; body: string; tag: string }) => unknown = () => {}
export const wireLimits = (w: { notify: typeof notify }) => void (notify = w.notify)

function take(limits: Limit[], whole: boolean) {
  const s = load()
  const before = JSON.stringify([s.available, s.limits])
  const now = Date.now()
  // An event brings only some windows: the others stay as they were.
  s.limits = whole ? limits : [...s.limits.filter((l) => open(l, now) && !limits.some((n) => n.kind === l.kind && n.scope === l.scope)), ...limits].sort((a, b) => order(a) - order(b))
  if (whole || limits.length) s.available = s.limits.length > 0
  s.at = now
  for (const { limit, step } of dueWarnings(s.limits, s.warned, now)) {
    logger.info({ kind: limit.kind, step }, 'claude limits: warned')
    const resets = resetWords(limit.resetsAt, now)
    void Promise.resolve(notify({ title: `Claude usage: ${limit.percent}% of ${windowName(limit)}`, body: `${resets ? `It starts again ${resets}. ` : ''}Underboss and all your Claude chats share it.`, tag: `claude-limit-${limit.kind}` })).catch(() => {})
  }
  save()
  if (JSON.stringify([s.available, s.limits]) !== before) hub.publish({ type: 'claude.limits', ...currentLimits(now) }, { replay: false })
}
const order = (l: Limit) => (l.kind === 'session' ? 0 : l.kind === 'weekly_all' ? 1 : 2)

/** The helper's stream (coordinator.ts). */
export function heardLimits(info: unknown) {
  const rows = readEvent(info)
  if (rows.length) take(rows, false)
}

let asking: Promise<Limits> | null = null
/** Ask Claude now, unless the last answer is younger than `maxAgeMs`. One at a time. */
export function askLimits(maxAgeMs = OLD_MS): Promise<Limits> {
  const s = load()
  if (s.at && s.available !== null && Date.now() - s.at < maxAgeMs && (s.limits.length || !s.available)) return Promise.resolve(currentLimits())
  asking ??= run()
    .then((rows) => {
      if (rows === 'none') take([], true)
      else if (rows) take(rows, true)
      return currentLimits()
    })
    .finally(() => (asking = null))
  return asking
}

/** null: no answer this time (Claude missing, too slow): what was known stays. */
function run(): Promise<Limit[] | 'none' | null> {
  return new Promise((resolve) => {
    let done = false
    let buf = ''
    const childEnv = { ...process.env }
    for (const k of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'AUTH_PASSPHRASE', 'APP_KEY', 'VOICE_RELAY_TOKEN']) delete childEnv[k]
    const proc = spawn(env.get('CLAUDE_BIN') || 'claude', ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'user'], {
      cwd: path.join(projectRoot(), 'coordinator'),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const end = (r: Limit[] | 'none' | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (r === null) logger.info('claude limits: no answer this time')
      proc.kill()
      resolve(r)
    }
    const timer = setTimeout(() => end(null), ASK_LIMIT_MS)
    proc.on('error', () => end(null))
    proc.on('close', () => end(null))
    proc.stdout.on('data', (d) => {
      buf += d
      let i
      while (!done && (i = buf.indexOf('\n')) >= 0) {
        const r = readUsage(buf.slice(0, i))
        buf = buf.slice(i + 1)
        if (r) end(r === 'unknown' ? null : r)
      }
    })
  })
}

/** While someone has Underboss open, look every 15 minutes: the chats use the limits too, not only the helper. */
export function watchLimits(inUse: () => boolean) {
  setInterval(() => {
    if (inUse()) void askLimits(14 * 60_000).catch(() => {})
  }, 5 * 60_000).unref()
}
