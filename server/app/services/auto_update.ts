import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from '#services/paths'
import coordinator from '#services/coordinator'
import { handsFreeActive, presenceMode } from '#services/presence'
import { otherVersion } from '#services/check_in'

/**
 * Underboss updates itself (Menawer by voice, 2026-12-12: "make it update automatically, with nothing for the user to
 * do, including the bridge on the person's computer"). Only on a plugin install, i.e. when the folder above this
 * bridge holds a config.json naming it; a bridge set up by hand is never touched. This side only decides when to ask:
 * when the hourly check-in heard of another version (services/check_in.ts), and twice a day anyway; always when nobody
 * has used Underboss for a few minutes. `bin/auto-update.mjs` then runs the plugin's manager
 * outside this process (an update restarts the bridge), and the manager looks for a new version and installs it.
 */
const TICK_MS = 60_000
const FIRST_LOOK_MS = 10 * 60_000 // not right after a start: the person may be setting it up
export const QUIET_MS = 5 * 60_000
export const LOOK_EVERY_MS = 12 * 3_600_000
export const LOOK_NEWS_MS = 50 * 60_000 // another version is out

let lastUsedAt = Date.now()
let askedAt = 0

/** A call, Fake real-time, or the app on screen: someone is there. */
export const someoneThere = () => coordinator.inCall || handsFreeActive() || presenceMode() !== 'away'
/** Someone is there, or a request is being answered. */
const inUse = () => someoneThere() || coordinator.status.busy

/** Nobody has used Underboss for a few minutes, so restarting it disturbs no one (GET /local/status). */
export const quiet = (now = Date.now()) => !inUse() && now - lastUsedAt >= QUIET_MS

/** Is it time to look? `lookedAt` is the manager's last look (auto-update.json), `asked` our last ask. */
export function dueToLook(t: { now: number; startedAt: number; lookedAt: number; askedAt: number; news?: boolean }) {
  return t.now - t.startedAt >= FIRST_LOOK_MS && t.now - t.lookedAt >= (t.news ? LOOK_NEWS_MS : LOOK_EVERY_MS) && t.now - t.askedAt >= 30 * 60_000
}

const readJson = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** The plugin install this bridge belongs to (the folder above holds a config.json naming it), or null: one set up by hand. */
export function pluginInstall(): { home: string; config: Record<string, any> } | null {
  const root = projectRoot()
  const home = path.dirname(root)
  const config = readJson(path.join(home, 'config.json'))
  return config?.source && path.resolve(String(config.bridge ?? '')) === root ? { home, config } : null
}

/** Starts the clock; does nothing on a bridge that isn't a plugin install. */
export function watchForUpdates() {
  const root = projectRoot()
  const install = pluginInstall()
  if (!install) return false
  const { home } = install
  const startedAt = Date.now()
  setInterval(() => {
    const now = Date.now()
    if (inUse()) lastUsedAt = now
    const last = readJson(path.join(home, 'auto-update.json'))
    const lookedAt = Number(last?.lookedAt) || 0
    // One that didn't work here is skipped until the next is out.
    const other = otherVersion()
    const news = Boolean(other && other !== last?.skip)
    if (!quiet(now) || !dueToLook({ now, startedAt, lookedAt, askedAt, news })) return
    askedAt = now
    execFile(process.execPath, [path.join(root, 'bin', 'auto-update.mjs'), ...(news ? ['--now'] : [])], { windowsHide: true }, () => {})
  }, TICK_MS).unref()
  return true
}
