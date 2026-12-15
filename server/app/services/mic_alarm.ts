import path from 'node:path'
import { pathToFileURL } from 'node:url'
import logger from '@adonisjs/core/services/logger'

/**
 * The phone's microphone giving up, said at once (15 Dec 2026, Menawer: "with CarPlay I hear nothing at all", and "add a
 * guard so it doesn't break again"). From 10 Dec every switch of Voice mode's microphone to the car failed, and nobody
 * knew for five days: the phone only logged it, and the loop waited silently ("paused"). Now the bridge watches the
 * phone's own log line for that moment (`native.hfmic.restart_failed` … "gave up" / "too many restarts") and tells the
 * person on their phone, once in 30 minutes; a tester's computer also sends a report to underbossai.com, so it reaches
 * the people behind Underboss without anyone reading it out. Pure decision + injected effects, tested in
 * tests/unit/mic_alarm.spec.ts (tests never notify for real).
 */
export type MicAlarm = { route: string; car: boolean }

/** Did this phone log line say the microphone gave up? */
export function micGaveUp(event: string, detail: Record<string, unknown> | undefined): MicAlarm | null {
  if (event !== 'native.hfmic.restart_failed') return null
  if (!/gave up|too many restarts/i.test(String(detail?.error ?? ''))) return null
  const route = String(detail?.route ?? '?')
  return { route, car: /CarAudio/.test(route) }
}

export const ALARM_EVERY_MS = 30 * 60_000

/** What the person sees: plain words, the car named when it was the car. */
export function alarmText(a: MicAlarm) {
  return a.car
    ? { title: "Underboss can't hear you through the car", body: 'The car’s microphone stopped. Switch the sound to the iPhone, or tap the circle to start again.' }
    : { title: "Underboss can't hear you", body: 'The microphone stopped. Tap the circle to start again.' }
}

export type Effects = {
  now: () => number
  notify: (p: { title: string; body: string; tag?: string }) => Promise<unknown>
  report: (r: { kind: string; step: string; message: string }) => Promise<unknown>
  owner: () => boolean
}

let last = -Infinity // never yet
/** For tests: forget the last alarm. */
export const resetMicAlarm = () => (last = -Infinity)

/** One phone log line in; true when it raised the alarm. Never throws. */
export async function noteMicLog(event: string, detail: Record<string, unknown> | undefined, fx: Effects = defaults()) {
  const hit = micGaveUp(event, detail)
  if (!hit) return false
  const now = fx.now()
  if (now - last < ALARM_EVERY_MS) return false
  last = now
  logger.warn({ route: hit.route, car: hit.car }, 'mic alarm: the phone microphone gave up')
  const text = alarmText(hit)
  await fx.notify({ ...text, tag: 'mic-alarm' }).catch(() => {})
  if (!fx.owner()) {
    await fx
      .report({ kind: 'phone', step: 'microphone', message: `The phone's microphone gave up on ${hit.route}${hit.car ? ' (CarPlay)' : ''} in Voice mode.` })
      .catch(() => {})
  }
  return true
}

function defaults(): Effects {
  return {
    now: () => Date.now(),
    notify: async (p) => (await import('#services/push')).notify(p, { always: true }),
    report: async (r) => {
      const { projectRoot } = await import('#services/paths')
      const mod = await import(pathToFileURL(path.join(projectRoot(), 'bin', 'report.mjs')).href)
      return mod.sendReport(r)
    },
    owner: () => !process.env.VOICE_USER_NAME?.trim(),
  }
}
