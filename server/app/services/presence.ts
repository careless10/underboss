import coordinator from '#services/coordinator'

/**
 * Where Menawer is right now, worked out only from the Voice app (nothing on the Mac is
 * checked): on a call, the app open on his phone, or away. The Smart Queue uses it to decide
 * how each update reaches him (docs/smart-queue-plan.md).
 */
export type PresenceMode = 'call' | 'phone' | 'away'

// The app says when it's on screen, and keeps saying it; one that stopped counts as away.
const PRESENT_MS = 45_000
let visibleAt = 0

/** The app reports that it's on screen (or went to the background). */
export function setVisible(visible: boolean) {
  visibleAt = visible ? Date.now() : 0
}

/**
 * Fake real-time (hands-free) running on the phone (Menawer, 2026-11-22): it says session updates
 * itself, like the voice on a call, so a call-back waits instead of ringing over it and nothing is
 * notified. The phone says so (build 83+: POST /api/handsfree while it runs, every 30 s, and off when
 * it stops), and each hands-free log line counts too (older builds log every turn).
 */
const HANDS_FREE_MS = 90_000
let handsFreeAt = 0
let handsFreeSeenAt = 0 // the last sign of Voice mode, also after it stopped
let handsFreeActs = false // the app said it opens directions, links and browser steps (build 94+, phone_actions.ts)
/** `acts`: the phone's heartbeat says whether it handles phone actions; log lines leave it as it was. */
export function setHandsFree(on: boolean, now = Date.now(), acts?: boolean) {
  handsFreeAt = on ? now : 0
  if (on) handsFreeSeenAt = now
  if (!on) handsFreeActs = false
  else if (acts !== undefined) handsFreeActs = acts
}
export const handsFreeActive = (now = Date.now()) => now - handsFreeAt < HANDS_FREE_MS
/** Voice mode is on, or was in the last `withinMs`: a reply not read yet may still be read (the phone's leftover, 30 min). */
export const voiceLately = (now = Date.now(), withinMs = 30 * 60_000) => handsFreeActive(now) || (handsFreeSeenAt > 0 && now - handsFreeSeenAt < withinMs)
/**
 * His last words ended the Voice conversation (services/ending.ts): the phone is saying goodbye and about to stop, so it
 * won't read out an answer that comes now. He may still talk on (the next turn clears this), or the phone may never say
 * it stopped: after LEAVING_MS it counts as running again.
 */
const LEAVING_MS = 30_000
let leavingAt = 0
export function setVoiceLeaving(leaving: boolean, now = Date.now()) {
  leavingAt = leaving ? now : 0
}
export const voiceLeaving = (now = Date.now()) => now - leavingAt < LEAVING_MS
/** An update for him while Voice is closing: wait for it to stop, let the phone say it (he talked on), or ring/notify now. */
export function whileLeaving(s: { active: boolean; leaving: boolean; spoken: boolean }): 'wait' | 'phone' | 'deliver' {
  if (s.spoken) return 'phone'
  if (!s.active) return 'deliver'
  return s.leaving ? 'wait' : 'phone'
}
/** Fake real-time runs in an app that opens directions, links and browser steps (older builds would ignore them). */
export const handsFreeCanAct = (now = Date.now()) => handsFreeActive(now) && handsFreeActs
/**
 * A phone log line: any `handsfree.*` means it's running, except a turn that ended it (a quiet
 * minute, or he stopped it) and the microphone refused in the background (it's "paused" and can't
 * speak until it gets it back: `handsfree.mic_back`).
 */
export function handsFreeLogged(event: string, detail: Record<string, unknown>) {
  if (!event.startsWith('handsfree.')) return
  const ended = event === 'handsfree.turn' && (detail.verdict === 'idle' || detail.verdict === 'stopped')
  const paused = event === 'handsfree.mic_refused' && detail.appState !== 'active'
  setHandsFree(!ended && !paused)
}

export function presenceMode(): PresenceMode {
  if (coordinator.inCall) return 'call'
  if (Date.now() - visibleAt < PRESENT_MS) return 'phone'
  return 'away'
}
