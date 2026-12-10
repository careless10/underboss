import { api } from './api'
import { diag } from './diag'

declare const __PAGE_BUILD__: string

/**
 * Bridge to the native Voice app (ios/VoiceBridge, WKWebView). Inside it, web push isn't
 * available; the app uses APNs and CallKit instead and talks to the page through
 * `window.webkit.messageHandlers.voiceNative` (page → app) and `window.__voiceNative` (app → page).
 */
type Handlers = {
  onTokens?: (t: { apns?: string; voip?: string; permission?: string }) => void
  onAnswer?: (call: { text?: string; from?: string }) => void
  onEnd?: () => void
  onNativeCall?: (active: boolean, muted: boolean) => void
  onNativeEvent?: (e: { type: string; on?: string; role?: string; text?: string }) => void
}

const handler = () => (window as any).webkit?.messageHandlers?.voiceNative

export const isNativeApp = () => Boolean(handler())

export function toNative(message: Record<string, unknown>) {
  try {
    handler()?.postMessage(message)
  } catch {}
}

const listeners: Handlers = {}
let lastTokens: { apns?: string; voip?: string; permission?: string } | null = null

// The app calls these with evaluateJavaScript.
;(window as any).__voiceNative = {
  onTokens: (t: { apns?: string; voip?: string; permission?: string }) => {
    lastTokens = t
    if (t.apns || t.voip) api.pushNative(t.apns, t.voip).catch(() => {})
    listeners.onTokens?.(t)
  },
  onAnswer: (call: { text?: string; from?: string }) => listeners.onAnswer?.(call),
  onEnd: () => listeners.onEnd?.(),
  onNativeEvent: (e: { type: string; on?: string; role?: string; text?: string }) => {
    // Captions are too frequent to log; the rest are a handful per call.
    if (e.type !== 'caption') diag('native.event', { type: e.type, on: e.on, handled: Boolean(listeners.onNativeEvent) })
    listeners.onNativeEvent?.(e)
  },
  // Steps from the app itself (Siri, call start), so they show in the bridge log.
  onNativeLog: (e: Record<string, string>) => {
    const { event, ...detail } = e
    diag(`native.${event || 'log'}`, detail)
  },
  onCaps: (c: Record<string, string>) => {
    nativeCaps = c
    diag('native.caps', { ...c, page: __PAGE_BUILD__ })
  },
  onNativeCall: (s: { active?: string; muted?: string }) => {
    nativeCallActive = s.active === 'true'
    diag('native.call', { active: s.active, page: __PAGE_BUILD__ })
    listeners.onNativeCall?.(nativeCallActive, s.muted === 'true')
  },
}

/** What this build of the app can do (older builds send nothing). */
export let nativeCaps: Record<string, string> = {}

/** True while the app runs a call natively (CallKit); the page must not start its own. */
export let nativeCallActive = false

export function onNative(h: Handlers) {
  Object.assign(listeners, h)
  if (h.onTokens && lastTokens) h.onTokens(lastTokens)
}

export const nativeTokens = () => lastTokens

/** Tell the app the page is ready (it then sends tokens and any call answered at launch). */
export function nativeReady() {
  toNative({ type: 'ready' })
}
