import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import app from '@adonisjs/core/services/app'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { apnsConfigured, sendApns, type ApnsResult } from '#services/apns'
import { projectRoot } from '#services/paths'
import { relayConfig } from '#services/relay'

/**
 * The iPhones this computer can ring and notify. Sending to an iPhone needs Underboss's Apple key:
 *  - 'own': the key is on this computer (Menawer's own bridge), so it goes straight to Apple, as always.
 *  - 'relay': a member's computer asks Underboss's server (relay/src/push.ts), where the key stays. The server sends
 *    only to the phones that signed in to this member's computer last, and never keeps or logs the words.
 *  - null: neither, so no iPhone can be reached.
 * Until 2026-12-13 only 'own' existed, and a member's helper still promised calls that never came (a tester's iPhone),
 * so `canRing` and `canNotify` are true only when a way to send is known to work for that phone.
 */
type Iphone = { apns?: string; voip?: string; updatedAt: number; /** The server took this phone and can send. */ relayed?: boolean }
export type IphoneMessage = { kind: 'ring'; id: string; from: string; text: string } | { kind: 'notify'; id: string; title: string; body: string; url: string }

const file = () => process.env.PUSH_NATIVE_FILE || path.join(projectRoot(), 'storage', 'push-native.json')
let list: Iphone[] | null = null
function phones() {
  if (list) return list
  if (app.inTest && !process.env.PUSH_NATIVE_FILE) return (list = []) // tests share storage/ with the live bridge: never a real phone
  try {
    list = JSON.parse(fs.readFileSync(file(), 'utf8')) as Iphone[]
  } catch {
    list = []
  }
  return list
}
function save() {
  list = phones().filter((d) => d.voip || d.apns)
  if (app.inTest && !process.env.PUSH_NATIVE_FILE) return
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(file(), JSON.stringify(list, null, 2), { mode: 0o600 })
}

/** How this computer reaches an iPhone. The server knows the Underboss app only, not Underboss Dev. */
export function iphoneWay(): 'own' | 'relay' | null {
  if (apnsConfigured()) return 'own'
  return relayConfig() && (env.get('APNS_TOPIC') ?? 'com.uniqarn.voice') === 'com.uniqarn.voice' ? 'relay' : null
}
const reachable = (d: Iphone) => iphoneWay() === 'own' || (iphoneWay() === 'relay' && d.relayed === true)
export const canRingIphones = () => phones().some((d) => d.voip && reachable(d))
export const canNotifyIphones = () => phones().some((d) => d.apns && reachable(d))
export const iphoneCount = () => phones().length

/** The app reports its tokens (either may be missing until iOS hands it out). */
export function registerIphone(device: { apns?: string; voip?: string }): Promise<void> {
  const valid = (t?: string) => (t && /^[0-9a-f]{64,200}$/i.test(t) ? t : undefined)
  const apns = valid(device.apns)
  const voip = valid(device.voip)
  if (!apns && !voip) throw new Error('No valid token')
  const same = (d: Iphone) => Boolean((apns && d.apns === apns) || (voip && d.voip === voip))
  const old = phones().find(same)
  list = [...phones().filter((d) => !same(d)), { apns: apns ?? old?.apns, voip: voip ?? old?.voip, updatedAt: Date.now(), relayed: old?.relayed }].slice(-5)
  save()
  return tellRelay()
}

type Answer = { status: number; body: any } | null // null: the server couldn't be reached
async function ask(route: string, body: object): Promise<Answer> {
  const relay = relayConfig()
  if (!relay) return null
  try {
    const res = await fetch(`${relay.url}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${relay.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  } catch {
    return null
  }
}

/**
 * Tells the server which phones signed in here and when. One that signed in to another computer since is no longer
 * ours ('moved') and is forgotten, so an old computer can't ring it.
 */
export async function tellRelay(): Promise<void> {
  if (iphoneWay() !== 'relay') return
  const mine = phones().filter((d) => d.voip || d.apns)
  if (!mine.length) return
  const r = await ask('/v1/push/phones', { phones: mine.map((d) => ({ voip: d.voip, apns: d.apns, at: d.updatedAt })) })
  if (!r || r.status === 429 || r.status >= 500) return // not now: keep what we know and ask again later
  const ready = r.status === 200 && r.body?.ready === true
  mine.forEach((d, i) => {
    const a = r.body?.phones?.[i]
    if (a?.voip === 'moved') d.voip = undefined
    if (a?.apns === 'moved') d.apns = undefined
    if (d.relayed !== ready) logger.info({ status: r.status, ready }, 'iphones: the server can reach a phone here')
    d.relayed = ready
  })
  save()
}

const RETRY_MS = [0, 1500, 5000]
async function viaRelay(token: string, m: IphoneMessage, waits: number[]): Promise<ApnsResult> {
  let last: ApnsResult = { ok: false, status: 0, reason: 'server not reachable' }
  for (const ms of waits) {
    if (ms) await new Promise((r) => setTimeout(r, ms))
    const r = await ask('/v1/push', { ...m, token }) // the same id each time, so a lost answer never rings twice
    if (!r) continue
    if (r.status === 200 && r.body?.ok) return { ok: true }
    last = r.status === 200 ? { ok: false, status: Number(r.body?.status) || 0, reason: String(r.body?.reason ?? '') } : { ok: false, status: r.status, reason: String(r.body?.error?.code ?? '') }
    if (last.status !== 0 && last.status < 500) break // an answer that won't change; push_off is 503 but says so below
    if (last.reason === 'push_off') break
  }
  return last
}

const GONE = new Set(['BadDeviceToken', 'Unregistered'])
async function send(d: Iphone, which: 'voip' | 'apns', m: IphoneMessage, waits: number[]): Promise<boolean> {
  const way = iphoneWay()
  if (!way) return false
  const go = () =>
    way === 'relay'
      ? viaRelay(d[which]!, m, waits)
      : m.kind === 'ring'
        ? sendApns(d[which]!, { callId: m.id, from: m.from, text: m.text }, 'voip')
        : sendApns(d[which]!, { aps: { 'alert': { title: m.title, body: m.body }, 'sound': 'default', 'thread-id': 'voice' }, url: m.url }, 'alert')
  let r = await go()
  if (!r.ok && r.reason === 'not_yours') {
    d.relayed = false
    await tellRelay() // not told yet (or it signed in elsewhere since, which removes it here)
    if (d[which]) r = await go()
  }
  if (r.ok) return true
  if (r.status === 410 || GONE.has(r.reason)) d[which] = undefined
  if (way === 'relay' && (r.status === 401 || r.status === 403 || r.reason === 'push_off')) d.relayed = false
  logger.warn({ kind: m.kind, way, status: r.status, reason: r.reason }, 'iphones: could not reach the phone')
  return false
}

async function toAll(which: 'voip' | 'apns', m: IphoneMessage, waits: number[]) {
  const to = phones().filter((d) => d[which])
  if (!to.length) return 0
  const sent = (await Promise.all(to.map((d) => send(d, which, m, waits)))).filter(Boolean).length
  save()
  return sent
}
/** Shows the iPhone's incoming-call screen (CallKit). Returns how many phones got it. */
export const ringIphones = (from: string, text: string, waits = RETRY_MS) => toAll('voip', { kind: 'ring', id: crypto.randomUUID(), from: from.slice(0, 80), text: text.slice(0, 1500) }, waits)
export const notifyIphones = (p: { title: string; body: string; url?: string }, waits = RETRY_MS) =>
  toAll('apns', { kind: 'notify', id: crypto.randomUUID(), title: p.title.slice(0, 200) || 'Underboss', body: p.body.slice(0, 1000), url: p.url?.startsWith('/') ? p.url.slice(0, 200) : '/' }, waits)

// A phone the server hasn't taken yet: right after a start (an update that brought this, a server that was away), then
// every ten minutes until it has.
if (!app.inTest) {
  const look = () => void (phones().some((d) => !d.relayed) && tellRelay().catch(() => {}))
  setTimeout(look, 5000).unref()
  setInterval(look, 10 * 60_000).unref()
}

/** For tests: read the file again. */
export const resetIphones = () => void (list = null)
