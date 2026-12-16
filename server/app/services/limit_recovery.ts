import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { askLimits, type Limits } from '#services/claude_limits'

/**
 * The helper stuck on Claude's usage limit gets going again by itself (16 Dec 2026, Menawer by voice: "while it's stuck
 * on the limit, restart it so it picks up a new login or a reset limit by itself, and tell me once when it works again";
 * then "not every 5 minutes: go by when the limit resets").
 *  - **Stuck:** its answer was Claude's "You've hit your … limit" (coordinator.ts #finish).
 *  - **At the reset Claude reports** (+1 min): asked with `claude -p /usage` (claude_limits.ts askLimits: free, no model,
 *    a new process, so it reads the current sign-in). Still full: asked again at the next reset it reports.
 *  - **A new sign-in** (/login to another account) is seen within a minute: `oauthAccount.accountUuid` in ~/.claude.json
 *    changes (read here and compared, never logged). Then the same free question; a new account that is full too waits
 *    for its own reset.
 *  - **Room again:** the helper is restarted (a running one keeps the sign-in it started with) and one notification goes
 *    out, also with notifications off.
 *  - **It answered normally** while stuck (extra usage, a reset that came early): the same notification, no restart.
 *  - No answer from /usage: asked again in 30 minutes. Stuck again within 15 minutes of a restart that /usage allowed:
 *    /usage isn't trusted for that episode (only a new sign-in, the 2-hour look or a real answer end it), so a limit
 *    /usage doesn't show can't restart it in a loop or send "working again" over and over.
 * Off: LIMIT_RECOVERY=off.
 */
export const AFTER_RESET_MS = 60_000
export const RETRY_MS = 30 * 60_000
export const DOUBT_MS = 15 * 60_000
export const DOUBT_RETRY_MS = 2 * 3_600_000
const TICK_MS = 60_000

export type Why = 'reset' | 'login' | 'answered'
export type Verdict = { room: true } | { room: false; checkAt: number }

/** What a /usage answer means for a stuck helper. `fresh`: it answered just now (not the last saved answer). */
export function verdict(l: Limits, fresh: boolean, login: boolean, now: number): Verdict {
  const retry = { room: false as const, checkAt: now + RETRY_MS }
  if (!fresh) return retry
  // No such limits to show: a sign-in without them (API key, setup-token). Counts only if the sign-in just changed.
  if (l.available === false) return login ? { room: true } : retry
  const full = l.limits.filter((x) => x.percent >= 100)
  if (!full.length) return l.limits.length ? { room: true } : retry
  const ends = full.map((x) => x.resetsAt).filter((t): t is number => t !== null && t > now)
  return ends.length ? { room: false, checkAt: Math.max(...ends) + AFTER_RESET_MS } : retry
}

const BODY: Record<Why, string> = {
  reset: 'Claude’s usage limit has reset.',
  login: 'It’s using your new Claude sign-in.',
  answered: 'Claude is answering again.',
}

export interface Deps {
  ask: () => Promise<{ limits: Limits; fresh: boolean }>
  account: () => Promise<string | null>
  restart: (why: Why) => void
  notify: (m: { title: string; body: string; tag: string }) => unknown
  now: () => number
  tickMs?: number
}

type Stuck = { since: number; account: string | null; checkAt: number; doubt: boolean }

export class LimitRecovery {
  #stuck: Stuck | null = null
  #timer: ReturnType<typeof setInterval> | null = null
  #checking = false
  #restartedAt = 0
  constructor(private d: Deps) {}

  get stuck() {
    return this.#stuck ? { ...this.#stuck } : null
  }

  /** The helper answered with Claude's usage-limit message. Again and again while it lasts: only the first counts. */
  async hit() {
    if (this.#stuck || process.env.LIMIT_RECOVERY === 'off') return
    const now = this.d.now()
    const s: Stuck = { since: now, account: null, checkAt: now, doubt: now - this.#restartedAt < DOUBT_MS }
    this.#stuck = s
    s.account = await this.d.account()
    logger.info({ doubt: s.doubt }, 'limit recovery: stuck on Claude’s usage limit')
    this.#timer = setInterval(() => void this.tick(), this.d.tickMs ?? TICK_MS)
    this.#timer.unref?.()
    await this.tick()
  }

  /** A normal answer: it works again by itself. */
  answered() {
    if (this.#stuck) this.#done('answered', false)
  }

  async tick() {
    const s = this.#stuck
    if (!s || this.#checking) return
    this.#checking = true
    try {
      const account = await this.d.account()
      const login = account !== null && account !== s.account
      if (!login && this.d.now() < s.checkAt) return
      const { limits, fresh } = await this.d.ask()
      if (this.#stuck !== s) return
      const now = this.d.now()
      const v = verdict(limits, fresh, login, now)
      if (v.room && (login || !s.doubt)) return this.#done(login ? 'login' : 'reset', true)
      if (login) s.account = account // full too: wait for its own reset, not a check every minute
      s.checkAt = v.room ? now + DOUBT_RETRY_MS : v.checkAt
      logger.info({ login, fresh, doubt: s.doubt, next: new Date(s.checkAt).toISOString() }, 'limit recovery: still out of usage')
    } catch (e) {
      logger.warn({ err: String(e).slice(0, 200) }, 'limit recovery: check failed')
      if (this.#stuck === s) s.checkAt = this.d.now() + RETRY_MS
    } finally {
      this.#checking = false
    }
  }

  #done(why: Why, restart: boolean) {
    const s = this.#stuck
    this.#stuck = null
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
    logger.info({ why, restart, stuckMin: s ? Math.round((this.d.now() - s.since) / 60_000) : null }, 'limit recovery: working again')
    if (restart) {
      this.#restartedAt = this.d.now()
      this.d.restart(why)
    }
    void Promise.resolve(this.d.notify({ title: 'Underboss is working again', body: BODY[why], tag: 'claude-limit-over' })).catch(() => {})
  }

  /** Tests. */
  stop() {
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
    this.#stuck = null
    this.#restartedAt = 0
  }
}

/** The signed-in Claude account on this computer (its id only), or null when it can't be read. */
export async function signedInAccount(): Promise<string | null> {
  const dir = process.env.CLAUDE_CONFIG_DIR
  const file = dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json')
  try {
    const id = JSON.parse(await fs.readFile(file, 'utf8'))?.oauthAccount?.accountUuid
    return typeof id === 'string' && id ? id : null
  } catch {
    return null
  }
}

let restart: (why: Why) => void = () => {}
let notify: Deps['notify'] = () => {}
/** start/coordinator.ts: how to restart the helper, and the notification (sent even with notifications off). */
export const wireRecovery = (w: { restart: typeof restart; notify: typeof notify }) => {
  restart = w.restart
  notify = w.notify
}

export const limitRecovery = new LimitRecovery({
  ask: async () => {
    const asked = Date.now()
    const limits = await askLimits(0)
    return { limits, fresh: (limits.at ?? 0) >= asked }
  },
  account: signedInAccount,
  restart: (why) => restart(why),
  notify: (m) => notify(m),
  now: () => Date.now(),
})
