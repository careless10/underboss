import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { projectRoot } from '#services/paths'

/**
 * Can the phone reach this computer? (14 Dec 2026: on a tester's PC the tunnel stopped in the morning and stayed off until
 * the evening; everything on the computer said "running" and nobody knew.) On a plugin install this bridge asks the tunnel's
 * program on this computer every few minutes whether it's connected: nothing leaves the computer for that (Menawer, the same
 * evening: nobody who watches their network should see calls going out all the time). Only when it says no, or can't be
 * asked, and once an hour anyway, the bridge looks at its own public address, as the phone would. When that doesn't answer
 * twice in a row and the internet does, the tunnel's service is started again (bin/tunnel.mjs). If that doesn't help, the report goes to underbossai.com, once a day.
 * A name this computer can't look up says nothing about the tunnel (a stopped one still has its name, and Cloudflare answers
 * for it), so that counts as "can't tell", like no internet.
 * Nothing is restarted while someone is on a call or has the app open, or when somebody just got in from outside: a
 * network that can't see its own address must not cut a tunnel that works. Never on a bridge set up by hand.
 */
const FIRST_LOOK_MS = 60_000
const LOOK_MS = 3 * 60_000
const LOOK_AGAIN_MS = 60_000 // after a miss, and after starting the tunnel again
const OUT_MS = 3_600_000 // the public address, when all is well
const OUT_BLIND_MS = 15 * 60_000 // ... and when the tunnel's program can't be asked
const OUTSIDE_MS = 5 * 60_000
const DAY = 24 * 3_600_000
const WAITS = [0, 10 * 60_000, 30 * 60_000] // before the first, second and third try

let outsideAt = 0
export const cameFromOutside = () => void (outsideAt = Date.now())

export interface Watch {
  misses: number
  tries: number
  triedAt: number
  reportedAt: number
  downSince: number
}
export const fresh = (): Watch => ({ misses: 0, tries: 0, triedAt: 0, reportedAt: 0, downSince: 0 })

/**
 * What to do after a look. `reachedBefore`: this computer has seen its address answer some day; if never, after three
 * tries it only tries once a day (its network may just not show it). Changes `w`.
 */
export function decide(w: Watch, look: { now: number; reached: boolean; internet: boolean; someoneThere: boolean; outsideAt: number; reachedBefore: boolean }): { restart: boolean; report: boolean } {
  const nothing = { restart: false, report: false }
  if (look.reached) {
    Object.assign(w, { ...fresh(), reportedAt: w.reportedAt })
    return nothing
  }
  if (!look.internet) return nothing
  w.misses++
  w.downSince ||= look.now
  if (w.misses < 2 || look.someoneThere || look.now - look.outsideAt < OUTSIDE_MS) return nothing
  const wait = WAITS[w.tries] ?? (look.reachedBefore ? 3_600_000 : DAY)
  if (look.now - w.triedAt < wait) return nothing
  const report = w.tries >= 2 && look.now - w.reportedAt >= DAY
  if (report) w.reportedAt = look.now
  w.tries++
  w.triedAt = look.now
  return { restart: true, report }
}

/** null = its name can't be looked up from here. */
const look = async (url: string) => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'manual' })).status < 400
  } catch (e) {
    return ['ENOTFOUND', 'EAI_AGAIN'].includes((e as any)?.cause?.code) ? null : false
  }
}
const answers = async (url: string) => Boolean(await look(url))
const internet = async () => (await answers('https://www.cloudflare.com/cdn-cgi/trace')) || (await answers('https://www.google.com/generate_204'))

/** Where cloudflared says on this computer how it is: the last "Starting metrics server on 127.0.0.1:20241/metrics" in its log. */
export const readyUrl = (log: string) => {
  const port = [...log.matchAll(/metrics server on (?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\/metrics/g)].at(-1)?.[1]
  return port ? `http://127.0.0.1:${port}/ready` : null
}
const tunnelLog = (label: string, home: string) => (process.platform === 'win32' ? path.join(home, 'logs', `${label}.log`) : path.join(os.homedir(), 'Library', 'Logs', `${label}.log`))
/** Is the tunnel connected, as cloudflared itself says? No answer where it should be = no. null: nobody knows where to ask. */
export async function connected(log: string): Promise<boolean | null> {
  // Asked again from the log after every "no": another start can have another port.
  ready.url ??= readyUrl(await fs.promises.readFile(log, 'utf8').catch(() => ''))
  if (!ready.url) return null
  const yes = await fetch(ready.url, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false)
  if (!yes) ready.url = null
  return yes
}
const ready: { url: string | null } = { url: null }

/** Is it time to look from outside? */
export const lookOutside = (w: { misses: number }, ready: boolean | null, sinceOut: number) => w.misses > 0 || ready === false || sinceOut >= (ready === null ? OUT_BLIND_MS : OUT_MS)

const file = () => path.join(projectRoot(), 'storage', 'address.json')
function reachedAt(origin: string): number {
  try {
    const s = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return s.origin === origin ? Number(s.reachedAt) || 0 : 0
  } catch {
    return 0
  }
}

const startTunnel = () =>
  new Promise<string>((resolve) =>
    execFile(process.execPath, [path.join(projectRoot(), 'bin', 'tunnel.mjs'), 'restart'], { windowsHide: true, timeout: 90_000 }, (error, out) => {
      try {
        resolve(String(JSON.parse(out).tunnel))
      } catch {
        resolve(`failed: ${String(error?.message ?? 'no answer').slice(0, 200)}`)
      }
    })
  )

async function report(w: Watch, label: string, home: string) {
  const { sendReport, tail } = await import(pathToFileURL(path.join(projectRoot(), 'bin', 'report.mjs')).href)
  const log = tunnelLog(label, home)
  await sendReport({ step: label, message: `The phone can't reach this computer for ${Math.round((Date.now() - w.downSince) / 60_000)} minutes, the internet works, and starting the tunnel again ${w.tries} times didn't help`, detail: tail(log, 40) })
}

export async function watchAddress(): Promise<boolean> {
  const { pluginInstall, someoneThere } = await import('#services/auto_update')
  const install = pluginInstall()
  if (!install) return false
  const w = fresh()
  let unseen = false
  let outAt = 0
  const label = String(install.config.tunnelLabel ?? 'app.voice.tunnel')
  const check = async () => {
    const origin = env.get('PUBLIC_ORIGIN') ?? ''
    if (!/^https:\/\//.test(origin)) return LOOK_MS // not connected yet
    const now = Date.now()
    if (!lookOutside(w, await connected(tunnelLog(label, install.home)), now - outAt)) return LOOK_MS
    outAt = now
    const seen = await look(`${origin}/healthz`)
    const reached = Boolean(seen)
    if (seen === null && !unseen && (unseen = true)) logger.info("address: this computer can't look up its own address, so it can't tell whether the phone reaches it")
    const before = reachedAt(origin)
    if (reached && w.misses) logger.info({ minutes: Math.round((now - w.downSince) / 60_000), tries: w.tries }, 'address: the phone can reach this computer again')
    if (reached && now - before > 3_600_000) fs.writeFileSync(file(), JSON.stringify({ origin, reachedAt: now }), { mode: 0o600 })
    const missed = w.misses
    const todo = decide(w, { now, reached, internet: reached || (seen === false && (await internet())), someoneThere: someoneThere(), outsideAt, reachedBefore: before > 0 })
    if (reached) return LOOK_MS
    if (missed < 2 && w.misses === 2 && !todo.restart) logger.warn('address: the phone may not reach this computer; not touching the tunnel now')
    if (todo.restart) {
      const tunnel = await startTunnel()
      logger.warn({ tunnel, tries: w.tries }, "address: the phone can't reach this computer; started the tunnel again")
    }
    if (todo.report) void report(w, label, install.home).catch(() => {})
    return seen === null ? LOOK_MS : LOOK_AGAIN_MS
  }
  const next = (ms: number) => {
    setTimeout(() => check().then(next, () => next(LOOK_MS)), ms).unref()
  }
  next(FIRST_LOOK_MS)
  return true
}
