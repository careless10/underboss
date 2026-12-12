import { randomBytes } from 'node:crypto'
import logger from '@adonisjs/core/services/logger'
import hub from '#services/event_hub'
import { handsFreeCanAct } from '#services/presence'

/**
 * Directions, links and the in-app browser on his phone without a Live call (2026-12-01, Menawer:
 * "do those work in Fake real-time too?" — they only travelled on the Live call's connection).
 * While Fake real-time runs on the phone (presence.ts handsFreeActive), an action goes out as a
 * `phone.action` event: on the event stream and in GET /api/updates, which the phone asks every
 * 4 s while it runs. Only the device running Fake real-time acts on it. A browser step's answer
 * comes back with POST /api/phone/browser-result.
 *
 * A Live call still uses its own connection (liveg.ts): `phoneOpen` and `phoneBrowser` there try
 * the call first and come here only without one.
 */

/** This computer is in Kuwait, by its clock: a place named without a country is a place in Kuwait. */
export const inKuwait = () => Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Kuwait'

/** Google Maps directions. In Kuwait they stay in Kuwait; elsewhere (customers) Google looks near the phone. */
export function mapsUrl(destination: string, kuwait = inKuwait()) {
  const place = !kuwait || /kuwait|الكويت/i.test(destination) ? destination : `${destination}, Kuwait`
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(place)}&travelmode=driving`
}

/** A full http(s) address, or '' (never a guess). */
export function webUrl(raw: unknown) {
  try {
    const u = new URL(String(raw ?? '').trim())
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : ''
  } catch {
    return ''
  }
}

/** Fake real-time is running in an app that handles phone actions (build 94+ says so in its heartbeat). */
export const phoneActionsReachable = () => handsFreeCanAct()

const newId = () => `p${randomBytes(6).toString('hex')}`

export function sendMaps(destination: string) {
  const id = newId()
  hub.publish({ type: 'phone.action', id, action: 'maps', destination, url: mapsUrl(destination) })
  logger.info({ id, destination: destination.slice(0, 80) }, 'phone action: maps (Fake real-time)')
  return id
}

export function sendLink(url: string, title: string) {
  const id = newId()
  hub.publish({ type: 'phone.action', id, action: 'link', url, title })
  logger.info({ id, host: new URL(url).host }, 'phone action: link (Fake real-time)')
  return id
}

export type BrowserStep = { action: string; url?: unknown; target?: unknown; direction?: unknown }
const waits = new Map<string, (result: string) => void>()
export const BROWSER_WAIT_MS = 25_000

/** One browser step in the Voice app's browser, answered with what the page shows (like the Live call's). */
export function browseViaHandsFree(step: BrowserStep): Promise<string> {
  const id = newId()
  logger.info({ id, action: step.action, url: step.url ? String(step.url).slice(0, 120) : undefined, target: step.target }, 'phone action: browser (Fake real-time)')
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      waits.delete(id)
      resolve('The page did not answer in time. Try reading it again, or say it is slow.')
    }, BROWSER_WAIT_MS)
    waits.set(id, (result) => {
      clearTimeout(timeout)
      waits.delete(id)
      resolve(result)
    })
    hub.publish({
      type: 'phone.action',
      id,
      action: 'browser',
      step: {
        action: step.action,
        url: step.url != null ? String(step.url) : undefined,
        target: step.target != null ? String(step.target) : undefined,
        direction: step.direction === 'up' ? 'up' : step.direction === 'down' ? 'down' : undefined,
      },
    })
  })
}

/** The phone's answer to a browser step. False: nobody is waiting for that id (late, or unknown). */
export function browserResult(id: string, result: string) {
  const wait = waits.get(id)
  if (!wait) return false
  wait(result.slice(0, 6000))
  return true
}
