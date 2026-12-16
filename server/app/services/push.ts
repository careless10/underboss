import fs from 'node:fs'
import path from 'node:path'
import webpush, { type PushSubscription } from 'web-push'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import hub, { type HubEvent } from '#services/event_hub'
import { projectRoot } from '#services/paths'
import coordinator from '#services/coordinator'
import { listSessions } from '#services/sessions'
import { canNotifyIphones, canRingIphones, iphoneCount, iphoneWay, notifyIphones, ringIphones } from '#services/iphones'
import { handsFreeActive, presenceMode, setVisible, voiceLeaving, whileLeaving } from '#services/presence'
import { spokenStatus } from '#services/spoken'
import { canRingPhones, notifyPhones, ringPhones } from '#services/ring_line'
import { classify, listQueue, norm } from '#services/queue'
import { atComputer } from '#services/at_computer'
import { called } from '#services/shown_names'

/**
 * Web Push to the installed app (iPhone Home Screen / Mac Dock), so Menawer can hang up
 * and still hear about replies. A notification goes out for a session's update, or for the
 * answer to his own request, when the app isn't on screen and no call is open (in a call
 * the voice says it). The VAPID key pair is generated here on first use and
 * kept in storage/ (gitignored, mode 600); it only identifies this server to Apple/Google.
 */

const dir = () => path.join(projectRoot(), 'storage')
const keyFile = () => path.join(dir(), 'push-vapid.json')
const subFile = () => path.join(dir(), 'push-subscriptions.json')

let vapid: { publicKey: string; privateKey: string } | null = null
let subs: PushSubscription[] = []
// His own switches (the app's Settings › Notifications), kept on disk. Rings on; notifications on
// unless turned off, and off on a new install (firstPrefs). Notifications off: nothing is pushed to any device. Rings off: the bridge never rings;
// what would have rung goes out as a notification instead (if those are on). `always` (the Settings
// test buttons, reminders he set himself) goes out either way.
export type NotifyPrefs = { notifications: boolean; rings: boolean }
const prefsFile = () => path.join(dir(), 'notify-prefs.json')
/**
 * The first switches on a computer with none saved (16 Dec 2026, Menawer by voice: "notifications off by default for new
 * users; they turn them on only if they want"). A computer that already had a phone signed in keeps them on, as it had
 * them, so an update changes nothing for anyone using it. Rings stay on: they only come when the person asked ("call me
 * back"). Written once, so it can't flip later when a phone signs in.
 */
export const firstPrefs = (phoneSignedInBefore: boolean): NotifyPrefs => ({ notifications: phoneSignedInBefore, rings: true })
let prefs: NotifyPrefs = { notifications: true, rings: true }
try {
  const saved = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'))
  prefs = { notifications: saved.notifications !== false, rings: saved.rings !== false }
} catch (e) {
  if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
    prefs = firstPrefs(fs.existsSync(path.join(dir(), 'paired.json')))
    try {
      fs.mkdirSync(dir(), { recursive: true })
      fs.writeFileSync(prefsFile(), JSON.stringify(prefs))
    } catch {}
  }
}
export const notifyPrefs = (): NotifyPrefs => ({ ...prefs })
export function setNotifyPrefs(next: Partial<NotifyPrefs>): NotifyPrefs {
  prefs = {
    notifications: typeof next.notifications === 'boolean' ? next.notifications : prefs.notifications,
    rings: typeof next.rings === 'boolean' ? next.rings : prefs.rings,
  }
  fs.mkdirSync(dir(), { recursive: true })
  fs.writeFileSync(prefsFile(), JSON.stringify(prefs))
  logger.info(prefs, 'push: his notification settings changed')
  if (!prefs.notifications) stopReminders()
  return notifyPrefs()
}

/** Some phone can be rung: an iPhone with a way to reach it (services/iphones.ts), or an Android phone with its line open (services/ring_line.ts). */
const canRing = () => canRingIphones() || canRingPhones()
/** Some device gets notifications now. */
function canNotify() {
  load()
  return canNotifyIphones() || canRingPhones() || subs.length > 0
}
export function nativeStatus() {
  return { configured: iphoneWay() !== null, devices: iphoneCount(), canRing: canRing() }
}

/** What "call me when it's done" can be right now, with the person's switches and phones: never promise more than that. */
export type CallBack = 'call' | 'notify' | 'app'
export function callBackPromise(): CallBack {
  if (prefs.rings && canRing()) return 'call'
  return prefs.notifications && canNotify() ? 'notify' : 'app'
}

/** A reminder goes out whatever the switches say, so only the phones decide. Null when one can be reached. */
export const reachNote = () =>
  canRing() || canNotify()
    ? null
    : 'This computer cannot ring or notify a phone right now. On an iPhone with iOS 26 the reminder still rings as an alarm if the Underboss app is opened before then. Say so in a few words; do not promise a ring.'

/** Ring the phone: a VoIP push that shows the iOS incoming-call screen (CallKit), and every Android phone on its own line. */
export async function ring(text: string, from: string | null, opts: { always?: boolean } = {}) {
  if (!prefs.rings && !opts.always) {
    logger.info({ from }, 'push: rings are off in his settings, sending a notification instead')
    await notify({ title: pretty(from), body: text.slice(0, 240), tag: `ring-${Date.now()}`, url: '/?from=push' }).catch(() => 0)
    return 0
  }
  const sent = (await ringIphones(pretty(from), text)) + ringPhones(pretty(from), text)
  if (sent) logger.info({ sent }, 'push: rang the phone')
  else logger.warn({ iphones: iphoneCount(), way: iphoneWay() }, 'push: no phone could be rung')
  return sent
}

// "Call me when you need me": after he hangs up that way, he gets ONE call when the work he's
// waiting for is really finished, not one per step. Kept on disk so a bridge restart (a deploy)
// doesn't forget it. Lasts up to CALLBACK_HOURS (default 8), for long tasks.
//   - "sent"/"started" confirmations: nothing.
//   - a question, blocker or error that needs him: ring now.
//   - a result or progress from a session whose job is still "working" (or busy): hold it.
//   - once that session is done/idle: ring, with everything held for it said as one update.
const callbackFile = () => path.join(dir(), 'push-callback.json')
let callbackUntil = 0
let held: Record<string, string[]> = {} // session → updates held until its work is finished
try {
  const saved = JSON.parse(fs.readFileSync(callbackFile(), 'utf8'))
  callbackUntil = Number(saved.until) || 0
  held = saved.held && typeof saved.held === 'object' ? saved.held : {}
} catch {}
function saveCallback() {
  try {
    fs.mkdirSync(dir(), { recursive: true })
    fs.writeFileSync(callbackFile(), JSON.stringify({ until: callbackUntil, held }))
  } catch {}
}
function setCallback(until: number) {
  callbackUntil = until
  if (!until) held = {}
  saveCallback()
}
let armedBy = { by: '', at: 0 }
export function armCallback(hours = Number(env.get('CALLBACK_HOURS') ?? 8), by = 'live call') {
  armedBy = { by, at: Date.now() }
  callbackUntil = Date.now() + hours * 3600_000
  saveCallback()
  logger.info({ hours, by }, 'push: call-back armed')
}
/** He no longer wants the call ("don't call me"): drops it and anything held for it. */
export function cancelCallback() {
  setCallback(0)
  logger.info('push: call-back cancelled')
}
/** For the coordinator's tools/callback.mjs: armed or not, until when, and whether it can ring at all. */
export const callbackStatus = () => ({
  armed: callbackArmed(),
  until: callbackUntil > Date.now() ? new Date(callbackUntil).toISOString() : null,
  rings: prefs.rings,
  phone: canRing(),
  held: Object.keys(held),
  ...SAY[callBackPromise()],
})
const SAY: Record<CallBack, { say?: string }> = {
  call: {},
  notify: { say: 'No call will come (call-backs are off, or no phone here can ring). Promise a notification instead, not a call.' },
  app: { say: 'Neither a call nor a notification will come (switched off, or no phone here can get one yet). Promise neither: say the answer will be in Chat.' },
}
// Rings off: a "call me later" falls back to the usual notifications.
export const callbackArmed = () => prefs.rings && Date.now() < callbackUntil && canRing()

const NEEDS_HIM = new Set(['blocked', 'question', 'error'])

// Several updates can decide to ring in the same moment (e.g. an answer and a question waiting
// when a call ends). They are gathered for a few seconds and said in ONE call, not one ring each.
const RING_GATHER_MS = 3000
let gathering: { parts: string[]; target: string | null } | null = null

/** One call with everything waiting (this session's held updates first), then disarm. */
function ringNow(text: string | null, target: string | null, why: string) {
  const parts: string[] = []
  if (target && held[target]) parts.push(...held[target])
  if (text) parts.push(text)
  for (const [t, list] of Object.entries(held)) if (t !== target) parts.push(...list.map((x) => `${pretty(t)}: ${x}`))
  setCallback(0)
  logger.info({ target, parts: parts.length, why, joined: Boolean(gathering) }, 'push: call-back ringing')
  if (gathering) {
    gathering.parts.push(...parts)
    return
  }
  gathering = { parts, target }
  setTimeout(() => {
    const call = gathering!
    gathering = null
    ring(call.parts.join(' Then: '), call.target).catch(() => {})
  }, RING_GATHER_MS)
}

const finishedAt: Record<string, number> = {}
/**
 * Ring for a held session whose work is now finished (its job isn't "working" and it isn't busy).
 * A fresh update from it rings at once; otherwise wait up to a minute for the coordinator to pass
 * on its final result, so the call says the result, not an old progress note.
 */
async function checkHeld(fresh?: string) {
  if (!callbackArmed() || handsFreeActive()) return // Fake real-time is on: it says them; ring once it's off
  const targets = Object.keys(held)
  if (!targets.length) return
  let list: Awaited<ReturnType<typeof listSessions>> = []
  try {
    list = await listSessions(0)
  } catch {
    return
  }
  for (const t of targets) {
    const s = list.find((x) => x.name === t)
    const working = s && s.live && (s.state === 'working' || s.status === 'busy')
    if (working) {
      delete finishedAt[t]
      continue
    }
    if (t === fresh) return ringNow(null, t, `${t} finished (${s?.state ?? 'gone'})`)
    finishedAt[t] ??= Date.now()
    if (Date.now() - finishedAt[t] >= 60_000) {
      delete finishedAt[t]
      return ringNow(null, t, `${t} finished a minute ago (${s?.state ?? 'gone'})`)
    }
  }
}
setInterval(() => checkHeld().catch(() => {}), 30_000).unref()

/**
 * "Sure, I'll ring you when it's done": the helper's own reply seconds after it set the call-back isn't the news he is
 * waiting for. Rung as such, it used up the one call (found 2026-12-13, testing a member's copy). A longer job done in
 * the same request still rings, and so does anything from a session.
 */
export const confirmsArming = (e: { origin?: string; target: string | null; state?: string }, armed = armedBy, now = Date.now()) =>
  armed.by === 'coordinator' && now - armed.at < 15_000 && e.origin !== 'peer' && !e.target && ['answer', 'question'].includes(e.state ?? 'answer')

/** A result for him while a call-back is armed: ring now, or hold it until the session is finished. */
export function considerCallback(text: string, target: string | null, state: string | undefined) {
  if (state === 'sent' || state === 'ack') return 'skip: hand-off confirmation'
  if (NEEDS_HIM.has(state ?? '')) return (ringNow(text, target, `needs him (${state})`), 'ring: needs him')
  if (!target) return (ringNow(text, target, 'answer from the coordinator itself'), 'ring: direct answer')
  ;(held[target] ??= []).push(text)
  saveCallback()
  checkHeld(target).catch(() => {})
  return 'hold: checking whether the session is still working'
}

function load() {
  if (vapid) return
  fs.mkdirSync(dir(), { recursive: true })
  try {
    vapid = JSON.parse(fs.readFileSync(keyFile(), 'utf8'))
  } catch {
    vapid = webpush.generateVAPIDKeys()
    fs.writeFileSync(keyFile(), JSON.stringify(vapid), { mode: 0o600 })
    logger.info('push: generated a VAPID key pair')
  }
  try {
    subs = JSON.parse(fs.readFileSync(subFile(), 'utf8'))
  } catch {
    subs = []
  }
}

// Apple and Google need a contact for the sender: a mailto: or https: URL.
function vapidDetails() {
  const email = env.get('ACME_EMAIL')
  const origin = env.get('PUBLIC_ORIGIN') ?? ''
  const subject = email ? `mailto:${email}` : origin.startsWith('https://') ? origin : 'https://voice.menawer.com'
  return { subject, publicKey: vapid!.publicKey, privateKey: vapid!.privateKey }
}

function save() {
  fs.writeFileSync(subFile(), JSON.stringify(subs, null, 2), { mode: 0o600 })
}

export function publicKey() {
  load()
  return vapid!.publicKey
}

export function subscribe(sub: PushSubscription) {
  load()
  if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error('Invalid subscription')
  subs = [...subs.filter((s) => s.endpoint !== sub.endpoint), sub].slice(-10)
  save()
}

export function unsubscribe(endpoint: string) {
  load()
  subs = subs.filter((s) => s.endpoint !== endpoint)
  save()
}

export function subscribed(endpoint: string) {
  load()
  return subs.some((s) => s.endpoint === endpoint)
}

export function presence(visible: boolean) {
  setVisible(visible)
  if (visible) {
    stopReminders() // he opened the app
    heldNormal = [] // the list there shows them; no summary needed
  }
}

// Away: normal updates (done, answer) wait and go out as one summary notification after a while,
// instead of one buzz each (docs/smart-queue-plan.md). Urgent ones go at once.
const SUMMARY_MS = 10 * 60_000
let heldNormal: { from: string | null; text: string }[] = []
let summaryTimer: NodeJS.Timeout | null = null
function holdForSummary(from: string | null, text: string) {
  heldNormal.push({ from, text })
  summaryTimer ??= setTimeout(() => {
    summaryTimer = null
    const list = heldNormal
    heldNormal = []
    if (!list.length || presenceMode() !== 'away') return
    const title = list.length === 1 ? `${pretty(list[0].from)} · Done` : `${list.length} updates`
    const body = list.map((x) => (list.length === 1 ? x.text : `${pretty(x.from)}: ${x.text}`)).join('\n')
    notify({ title, body: body.slice(0, 240), tag: `summary-${Date.now()}`, url: '/?from=push' }).catch(() => {})
  }, SUMMARY_MS)
}

// Repeat alert: when a session needs him and he doesn't open the app, the notification
// sounds again (a new tag, so iPhone alerts instead of silently replacing it). Once, and only while that question is
// still in "Needs you" (16 Dec 2026, Menawer by voice after "too many notifications": it was 3 times every 3 minutes,
// also for questions already answered on the computer; 8 questions made 30 notifications in one night).
let reminder: { timer: NodeJS.Timeout; left: number } | null = null

function stopReminders() {
  if (reminder) clearTimeout(reminder.timer)
  reminder = null
}

/** The session's question (or, without a session, a problem) is still in "Needs you": nobody answered it anywhere. */
export const stillWaiting = (target: string | null, list = listQueue()) =>
  list.some((i) => (target ? i.slot === 'ask' && norm(i.from) === norm(target) : i.slot === 'problem'))

function remind(payload: { title: string; body: string; tag: string; url: string }, target: string | null) {
  stopReminders()
  const everyMs = (env.get('PUSH_REMINDER_MINUTES') ?? 3) * 60_000
  const times = env.get('PUSH_REMINDER_TIMES') ?? 1
  if (!times || !everyMs) return
  const next = (n: number) => {
    reminder = {
      left: times - n,
      timer: setTimeout(() => {
        if (presenceMode() !== 'away') return stopReminders()
        if (!stillWaiting(target)) {
          logger.info({ tag: payload.tag }, 'push: reminder dropped, the question is not waiting any more')
          return stopReminders()
        }
        notify({ ...payload, title: `Reminder · ${payload.title}`, tag: `${payload.tag}-r${n + 1}` }).catch(() => {})
        if (n + 1 < times) next(n + 1)
        else reminder = null
      }, everyMs),
    }
  }
  next(0)
}

export async function notify(payload: { title: string; body: string; tag?: string; url?: string }, opts: { always?: boolean } = {}) {
  if (!prefs.notifications && !opts.always) {
    logger.info({ tag: payload.tag }, 'push: notifications are off in his settings, not sent')
    return 0
  }
  // At the computer (keyboard or mouse used in the last 2 minutes): what the phone would say is on the screen in front of
  // him (Menawer by voice, 16 Dec 2026). Alarms, rings he asked for and other `always` ones still go.
  if (!opts.always) {
    const here = await atComputer().catch(() => null)
    if (here?.at) {
      logger.info({ tag: payload.tag, idleS: here.idleS }, 'push: at the computer, not sent to the phone')
      return 0
    }
  }
  load()
  let sent = (await notifyIphones(payload).catch(() => 0)) + notifyPhones(payload.title, payload.body)
  if (!subs.length) return sent
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 3600, urgency: 'high', vapidDetails: vapidDetails() })
        sent++
      } catch (error: any) {
        // 404/410: the device dropped this subscription (app removed or permission revoked).
        if (error?.statusCode === 404 || error?.statusCode === 410) unsubscribe(sub.endpoint)
        logger.warn({ status: error?.statusCode, body: String(error?.body ?? '').slice(0, 200) }, 'push: send failed')
      }
    })
  )
  return sent
}

const pretty = (name: string | null) => (name ? called(name).replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : 'Underboss')
const STATE: Record<string, string> = { done: 'Done', blocked: 'Needs you', question: 'Question', error: 'Problem', ack: 'Started', answer: 'Answer', sent: 'Sent' }

hub.on('event', (e: HubEvent) => {
  // Smart Queue priority; null = only the plumbing confirming itself ("sent", "started",
  // "delivered"): never a notification.
  const priority = classify(e)
  if (!priority) return
  if (e.type === 'delivery' || e.type === 'turn.failed') {
    // A hand-off or request that failed: urgent, but only pushed when he's away.
    if (presenceMode() !== 'away') return
    const body = e.type === 'delivery' ? `Couldn't reach ${pretty(e.to)}${e.detail ? `: ${e.detail}` : ''}` : e.error
    notify({ title: 'Problem', body: body.slice(0, 240), tag: `fail-${e.seq}`, url: '/?from=push' }).catch(() => {})
    return
  }
  if (e.type !== 'turn.completed' || !e.text) return
  // Fake real-time (hands-free) is running on the phone: it says the update itself, like the voice
  // on a call. A call-back stays armed and rings once he has stopped it.
  const now = () => whileLeaving({ active: handsFreeActive(), leaving: voiceLeaving(), spoken: spokenStatus(e.id) !== null })
  const skip = () => decided(e, 'skip: Fake real-time is on, it says it')
  if (!handsFreeActive()) return deliver(e, priority)
  if (now() !== 'wait') return skip()
  // He has just said goodbye or "call me back" (2026-12-13): the phone stops in a few seconds and won't read this out.
  decided(e, 'wait: Voice is closing, decided once it has')
  const t = setInterval(() => {
    const next = now()
    if (next === 'wait') return
    clearInterval(t)
    if (next === 'phone') skip()
    else deliver(e, priority)
  }, 500)
})

type Update = Extract<HubEvent, { type: 'turn.completed' }>
const decided = (e: Update, decision: string) =>
  logger.info({ decision, state: e.state, target: e.target, armed: callbackArmed(), seq: e.seq }, 'push: update decision')

/** An update nobody is saying to him right now: ring (a call-back), notify, or leave it in the app's list. */
function deliver(e: Update, priority: NonNullable<ReturnType<typeof classify>>) {
  const armed = callbackArmed()
  const why = (decision: string) => decided(e, decision)
  // He asked to be called back: ring even with the app open on his screen (he may not be
  // looking at it). The event is marked, so the app doesn't start a call of its own too.
  // "Sent to X" / "started" are just the coordinator confirming the hand-off he made right before
  // hanging up: keep waiting for the real result (done, answer, question, blocked, error).
  if (armed && !coordinator.inCall && !confirmsArming(e)) {
    ;(e as Update & { ringing?: boolean }).ringing = true
    return why(considerCallback(e.text, e.target, e.state))
  }
  if (presenceMode() === 'phone') return why('skip: app on screen, it is in the list there')
  if (coordinator.inCall) {
    // An answer can land just as he hangs up ("call me when you're done"): if a call-back is
    // armed, wait for the call to finish and ring then, instead of dropping it.
    if (!armed) return why('skip: in a call, the voice tells him')
    why('wait: call still closing, ring after it ends')
    let tries = 0
    const t = setInterval(() => {
      if (coordinator.inCall && ++tries < 30) return
      clearInterval(t)
      if (coordinator.inCall) return why('skip: still in a call after 30 s')
      why(considerCallback(e.text, e.target, e.state))
    }, 1000)
    return
  }
  if (priority === 'low') return why('hold: low priority, kept in the list silently')
  if (priority === 'normal') {
    holdForSummary(e.target, e.text)
    return why('hold: normal, one summary notification later')
  }
  why('notify')
  const label = STATE[e.state]
  const payload = {
    title: label ? `${pretty(e.target)} · ${label}` : pretty(e.target),
    body: e.text.slice(0, 240),
    tag: `turn-${e.seq}`,
    url: '/?from=push',
  }
  notify(payload).catch(() => {})
  if (e.state === 'blocked' || e.state === 'question') remind(payload, e.target)
}
