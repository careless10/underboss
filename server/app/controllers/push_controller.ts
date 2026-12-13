import type { HttpContext } from '@adonisjs/core/http'
import { registerIphone } from '#services/iphones'
import { nativeStatus, notify, notifyPrefs, presence, publicKey, ring, setNotifyPrefs, subscribe, subscribed, unsubscribe } from '#services/push'

export default class PushController {
  /** GET /api/push?endpoint= → the server's public key, and whether this device is subscribed. */
  async show({ request }: HttpContext) {
    const endpoint = String(request.input('endpoint') ?? '')
    return { publicKey: publicKey(), subscribed: endpoint ? subscribed(endpoint) : false }
  }

  /** POST /api/push/subscribe { subscription } */
  async subscribe({ request, response }: HttpContext) {
    try {
      subscribe(request.input('subscription'))
      return { ok: true }
    } catch (error) {
      return response.badRequest({ error: (error as Error).message })
    }
  }

  /** POST /api/push/unsubscribe { endpoint } */
  async unsubscribe({ request }: HttpContext) {
    unsubscribe(String(request.input('endpoint') ?? ''))
    return { ok: true }
  }

  /** POST /api/push/test → sends a test notification to every subscribed device. */
  async test() {
    const sent = await notify({ title: 'Underboss', body: 'Notifications are on. Session updates will show up here.', tag: 'test', url: '/' }, { always: true })
    return { sent }
  }

  /** POST /api/push/native { apns?, voip? } → the native Voice app's APNs tokens. */
  async native({ request, response }: HttpContext) {
    try {
      // The phone needn't wait for Underboss's server to take it (services/iphones.ts tells it, and tries again if it can't).
      registerIphone({ apns: request.input('apns') ?? undefined, voip: request.input('voip') ?? undefined }).catch(() => {})
      return { ok: true, ...nativeStatus() }
    } catch (error) {
      return response.badRequest({ error: (error as Error).message })
    }
  }

  /** GET /api/push/native → whether the bridge can notify / ring the native app. */
  async nativeInfo() {
    return nativeStatus()
  }

  /** POST /api/push/test-call { text?, seconds? } → rings the native app once, now or after a few seconds (time to lock the phone). */
  async testCall({ request }: HttpContext) {
    const text = String(request.input('text') || 'This is a test call from Underboss. Everything is working.').slice(0, 500)
    const seconds = Math.min(60, Math.max(0, Number(request.input('seconds')) || 0))
    if (!seconds) return { rang: await ring(text, null, { always: true }) }
    setTimeout(() => ring(text, null, { always: true }).catch(() => 0), seconds * 1000)
    return { rang: 0, in: seconds }
  }

  /** GET /api/push/prefs → his switches: { notifications, rings }. */
  async prefs() {
    return notifyPrefs()
  }

  /** POST /api/push/prefs { notifications?, rings? } → turn notifications or call-back rings on or off. */
  async setPrefs({ request }: HttpContext) {
    const flag = (v: unknown) => (typeof v === 'boolean' ? v : undefined)
    return setNotifyPrefs({ notifications: flag(request.input('notifications')), rings: flag(request.input('rings')) })
  }

  /** POST /api/presence { visible } → the app is (or stopped being) on screen. */
  async presence({ request }: HttpContext) {
    presence(Boolean(request.input('visible')))
    return { ok: true }
  }
}
