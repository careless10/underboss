import { api } from './api'
import { markSeen } from './events'

/**
 * Notifications for the installed app. iPhone only allows web push for a site added to
 * the Home Screen (iOS 16.4+), and permission must be asked from a tap.
 */
export type PushState = 'unsupported' | 'needs-install' | 'off' | 'on' | 'denied'

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const installed = () =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

export function registerServiceWorker() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {})
}

export async function pushState(): Promise<PushState> {
  if (!supported()) return isIOS() && !installed() ? 'needs-install' : 'unsupported'
  if (Notification.permission === 'denied') return 'denied'
  const reg = await navigator.serviceWorker.getRegistration()
  const sub = await reg?.pushManager.getSubscription()
  if (!sub) return 'off'
  const { subscribed } = await api.push(sub.endpoint)
  return subscribed ? 'on' : 'off'
}

function keyBytes(base64url: string) {
  const b64 = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

/** Call from a tap. */
export async function enablePush(): Promise<PushState> {
  if (!supported()) return pushState()
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off'
  const reg = await navigator.serviceWorker.register('/sw.js')
  await navigator.serviceWorker.ready
  const { publicKey } = await api.push()
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }))
  await api.pushSubscribe(sub.toJSON())
  return 'on'
}

export async function disablePush(): Promise<PushState> {
  const reg = await navigator.serviceWorker.getRegistration()
  const sub = await reg?.pushManager.getSubscription()
  if (sub) {
    await api.pushUnsubscribe(sub.endpoint).catch(() => {})
    await sub.unsubscribe().catch(() => {})
  }
  return 'off'
}

/**
 * Tell the bridge while the app is on screen, so it only sends notifications when he's
 * away. Also remembers when he last looked, to tell which updates he missed.
 */
export function startPresence() {
  const report = () => {
    const visible = document.visibilityState === 'visible'
    markSeen()
    fetch('/api/presence', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'X-Voice-Bridge': '1' },
      body: JSON.stringify({ visible }),
    }).catch(() => {})
  }
  report()
  document.addEventListener('visibilitychange', report)
  window.addEventListener('pagehide', markSeen)
  setInterval(() => document.visibilityState === 'visible' && report(), 30_000)
}
