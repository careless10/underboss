import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { projectRoot } from '#services/paths'
import { installedVersion } from '#services/features'
import { memberCall } from '#services/underboss_invites'

/**
 * The check-in (Menawer by voice, 14 Dec 2026: "shouldn't we know which version a tester has?", and: no spam, nobody who
 * watches their network should see calls going out every little while). Once an hour, and once after a start, this computer
 * tells underbossai.com which Underboss it runs, Windows or Mac, and which app its phone opened last, and hears which
 * version is the newest. One small request; when it fails the next one is an hour later. With a newer version out,
 * auto_update.ts updates as soon as nobody is using Underboss, instead of at its own look twice a day.
 * Only on a plugin install with a member's account.
 */
const HOUR = 3_600_000
const AFTER_START_MS = 2 * 60_000
const file = () => process.env.CHECK_IN_FILE || path.join(projectRoot(), 'storage', 'check-in.json')

interface Saved {
  at?: number // the last one sent, also when it failed
  version?: string
  app?: string
  appAt?: number
}
const read = (): Saved => {
  try {
    return JSON.parse(fs.readFileSync(file(), 'utf8')) ?? {}
  } catch {
    return {}
  }
}
const write = (s: Saved) => {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), JSON.stringify(s), { mode: 0o600 })
  } catch {}
}

/** The app says its version each time it opens (`voicemode.app_start`, live_controller.ts). */
export function appOpened(version: unknown, agent: string) {
  if (typeof version !== 'string' || !/^[\w.() ]{1,24}$/.test(version)) return
  const phone = /okhttp|android/i.test(agent) ? 'Android' : /cfnetwork|darwin|iphone/i.test(agent) ? 'iPhone' : 'app'
  write({ ...read(), app: `${phone} ${version}`, appAt: Date.now() })
}

/** Due: an hour after the last one, or at once when this is another version than last time. A crash loop doesn't count as a start. */
export const dueIn = (s: Saved, version: string, now = Date.now()) => (s.version !== version || !s.at || s.at > now ? 0 : Math.max(0, s.at + HOUR - now))

let newest: string | null = null
/** What the last answer said; null before the first. */
export const newestVersion = () => newest
/** The newest version, when it isn't the one here (a lower one counts too: that's how a bad release is taken back). */
export const otherVersion = () => (newest && newest !== installedVersion() ? newest : null)

type Call = (p: string, body: object) => Promise<{ status: number; body: Record<string, unknown> } | null>
export async function checkIn(call: Call = memberCall, version = installedVersion()): Promise<boolean> {
  const s = read()
  write({ ...s, at: Date.now(), version })
  const r = await call('/api/me/checkin', { version, platform: `${process.platform}-${process.arch}`, ...(s.app ? { app: s.app, appAt: s.appAt } : {}) })
  if (r?.status !== 200) return false
  newest = typeof r.body.latest === 'string' ? r.body.latest : null
  return true
}

export function startCheckIns() {
  const version = installedVersion()
  if (!version) return false
  const next = (ms: number) => {
    setTimeout(async () => {
      const ok = await checkIn().catch(() => false)
      logger.info({ ok, newest }, 'check-in')
      next(HOUR)
    }, ms).unref()
  }
  next(Math.max(AFTER_START_MS, dueIn(read(), version)))
  return true
}
